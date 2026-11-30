const ALLOWED_ORIGIN = "https://mahendra-usthili.github.io";
const FIREBASE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 12000;
const encoder = new TextEncoder();

let cachedJwks = null;
let cachedJwksAt = 0;

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin === ALLOWED_ORIGIN) headers["Access-Control-Allow-Origin"] = ALLOWED_ORIGIN;
  return headers;
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin),
    },
  });
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeJwtPart(value) {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value)));
}

async function getFirebaseJwks() {
  const now = Date.now();
  if (cachedJwks && now - cachedJwksAt < 60 * 60 * 1000) return cachedJwks;

  const response = await fetch(FIREBASE_JWKS_URL, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error("FIREBASE_CERTIFICATE_FETCH_FAILED");
  cachedJwks = await response.json();
  cachedJwksAt = now;
  return cachedJwks;
}

async function verifyFirebaseToken(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) throw new Error("UNAUTHORIZED");

  const pieces = token.split(".");
  if (pieces.length !== 3) throw new Error("UNAUTHORIZED");

  let header;
  let claims;
  try {
    header = decodeJwtPart(pieces[0]);
    claims = decodeJwtPart(pieces[1]);
  } catch {
    throw new Error("UNAUTHORIZED");
  }

  const projectId = env.FIREBASE_PROJECT_ID;
  if (!projectId || header.alg !== "RS256" || !header.kid) throw new Error("UNAUTHORIZED");

  const now = Math.floor(Date.now() / 1000);
  if (
    claims.aud !== projectId ||
    claims.iss !== `https://securetoken.google.com/${projectId}` ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.exp !== "number" ||
    typeof claims.iat !== "number" ||
    claims.exp <= now ||
    claims.iat > now + 60
  ) {
    throw new Error("UNAUTHORIZED");
  }

  const jwks = await getFirebaseJwks();
  const jwk = jwks.keys?.find((key) => key.kid === header.kid && key.alg === "RS256");
  if (!jwk) throw new Error("UNAUTHORIZED");

  const publicKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const signatureValid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    decodeBase64Url(pieces[2]),
    encoder.encode(`${pieces[0]}.${pieces[1]}`)
  );
  if (!signatureValid) throw new Error("UNAUTHORIZED");

  return { uid: claims.sub };
}

function validateMessages(body) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > MAX_MESSAGES) {
    throw new Error("INVALID_MESSAGES");
  }

  let totalChars = 0;
  const messages = body.messages.map((message) => {
    if (
      !message ||
      !["system", "user", "assistant", "model"].includes(message.role) ||
      typeof message.content !== "string" ||
      !message.content.trim() ||
      message.content.length > MAX_MESSAGE_CHARS
    ) {
      throw new Error("INVALID_MESSAGES");
    }
    totalChars += message.content.length;
    return { role: message.role, content: message.content };
  });

  if (totalChars > 40000) throw new Error("REQUEST_TOO_LARGE");
  return messages;
}

function mapGeminiMessages(messages) {
  const systemText = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");

  const contents = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" || message.role === "model" ? "model" : "user",
      parts: [{ text: message.content }],
    }));

  return { systemText, contents };
}

async function callGroq(env, messages, isPlan) {
  if (!env.GROQ_API_KEY) throw new Error("PROVIDER_NOT_CONFIGURED");

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: env.GROQ_MODEL || "openai/gpt-oss-20b",
      messages,
      max_tokens: isPlan ? 4096 : 1024,
      temperature: isPlan ? 0.2 : 0.7,
      ...(isPlan ? { response_format: { type: "json_object" } } : {}),
      stream: false,
    }),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Groq request failed", response.status, result?.error?.type || result?.error?.code || "provider_error");
    if (response.status === 401) throw new Error("INVALID_PROVIDER_KEY");
    if (response.status === 429) throw new Error("RATE_LIMIT");
    throw new Error("AI_PROVIDER_ERROR");
  }

  const content = result.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("EMPTY_AI_RESPONSE");
  return content;
}

async function callGemini(env, messages, isPlan) {
  if (!env.GEMINI_API_KEY) throw new Error("PROVIDER_NOT_CONFIGURED");

  const { systemText, contents } = mapGeminiMessages(messages);
  if (!contents.length) throw new Error("INVALID_MESSAGES");

  const model = env.GEMINI_MODEL || "gemini-3.8-flash";
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        contents,
        generationConfig: {
          temperature: isPlan ? 0.2 : 0.7,
          maxOutputTokens: isPlan ? 4096 : 1024,
          ...(isPlan ? { responseMimeType: "application/json" } : {}),
        },
      }),
    }
  );

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Gemini request failed", response.status, result?.error?.status || "provider_error");
    if (response.status === 401 || response.status === 403) throw new Error("INVALID_PROVIDER_KEY");
    if (response.status === 429) throw new Error("RATE_LIMIT");
    throw new Error("AI_PROVIDER_ERROR");
  }

  const content = result.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || "")
    .join("");
  if (typeof content !== "string" || !content.trim()) throw new Error("EMPTY_AI_RESPONSE");
  return content;
}

async function handleAiRequest(request, env, origin, isPlan) {
  const rawBody = await request.text();
  if (encoder.encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return jsonResponse({ error: "REQUEST_TOO_LARGE" }, 413, origin);
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: "INVALID_JSON" }, 400, origin);
  }

  let messages;
  try {
    messages = validateMessages(body);
  } catch (error) {
    return jsonResponse({ error: error.message }, 400, origin);
  }

  const provider = (env.AI_PROVIDER || (env.GROQ_API_KEY ? "groq" : "gemini")).toLowerCase();
  try {
    const content = provider === "groq"
      ? await callGroq(env, messages, isPlan)
      : provider === "gemini"
        ? await callGemini(env, messages, isPlan)
        : (() => { throw new Error("INVALID_AI_PROVIDER"); })();

    return jsonResponse({ content }, 200, origin);
  } catch (error) {
    const code = error.message || "AI_PROVIDER_ERROR";
    const status = code === "RATE_LIMIT" ? 429
      : code === "INVALID_PROVIDER_KEY" ? 502
      : code === "PROVIDER_NOT_CONFIGURED" ? 503
      : code === "UNAUTHORIZED" ? 401
      : 502;
    return jsonResponse({ error: code }, status, origin);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (origin !== ALLOWED_ORIGIN) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (origin && origin !== ALLOWED_ORIGIN) {
      return jsonResponse({ error: "ORIGIN_NOT_ALLOWED" }, 403, "");
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "focusflow-ai-api" }, 200, origin);
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "METHOD_NOT_ALLOWED" }, 405, origin);
    }

    const isChat = url.pathname === "/api/ai/chat";
    const isPlan = url.pathname === "/api/ai/plan";
    if (!isChat && !isPlan) return jsonResponse({ error: "NOT_FOUND" }, 404, origin);

    try {
      await verifyFirebaseToken(request, env);
    } catch {
      return jsonResponse({ error: "UNAUTHORIZED" }, 401, origin);
    }

    return handleAiRequest(request, env, origin, isPlan);
  },
};
