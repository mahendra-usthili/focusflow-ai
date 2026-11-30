# FocusFlow AI API Worker

This Worker provides the private server-side API used by the GitHub Pages frontend. It verifies Firebase ID tokens and keeps Gemini/Groq provider keys out of browser code.

## One-time setup

1. Create or sign in to a Cloudflare account and open **Workers & Pages**.
2. In Cloudflare, create an account API token with **Edit Cloudflare Workers** permission. Copy the token and your Cloudflare Account ID.
3. In GitHub, open **Settings → Secrets and variables → Actions → Secrets** and add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
4. In GitHub **Actions**, select **Deploy FocusFlow AI API** and click **Run workflow**. This deploys the Worker named `focusflow-ai-api`.
5. In Cloudflare **Workers & Pages → focusflow-ai-api → Settings → Variables and Secrets**, add exactly one provider key as a **Secret**:
   - `GROQ_API_KEY`, or
   - `GEMINI_API_KEY`
6. If you add both provider keys, add a plain-text variable `AI_PROVIDER` with value `groq` or `gemini`. If only one key is added, the Worker selects that provider automatically.
7. Copy the Worker URL, normally `https://focusflow-ai-api.<your-account-subdomain>.workers.dev`.
8. In GitHub **Settings → Secrets and variables → Actions → Variables**, create `VITE_API_BASE_URL` with the Worker URL only (no trailing slash and no `/api` path).
9. Run the **Deploy FocusFlow AI** workflow to rebuild GitHub Pages with the Worker URL.

## Provider defaults

- Groq model: `openai/gpt-oss-20b`
- Gemini model: `gemini-3.8-flash`

You can change these in Cloudflare Worker variables as `GROQ_MODEL` and `GEMINI_MODEL`.

## Security

- Never create a `VITE_GROQ_API_KEY` or `VITE_GEMINI_API_KEY` variable. Vite variables are shipped to the browser.
- The Worker accepts requests from `https://mahendra-usthili.github.io` and requires a valid Firebase ID token for AI chat and planning endpoints.
- The Firebase project ID used for token verification is configured in `wrangler.toml`.
- Configure Cloudflare rate limiting for the Worker before broad public promotion to control provider usage and costs.

## Endpoints

- `GET /health` — public Worker health check.
- `POST /api/ai/chat` — authenticated chat response.
- `POST /api/ai/plan` — authenticated daily-plan JSON response.
