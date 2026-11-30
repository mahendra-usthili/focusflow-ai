import { auth } from '../firebase/firebase';

/**
 * FocusFlow AI Service Layer
 * Gemini/Groq requests go through a secure authenticated backend. Provider keys never reach the browser.
 */

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');
const CHAT_ENDPOINT = `${API_BASE_URL}/api/ai/chat`;
const PLAN_ENDPOINT = `${API_BASE_URL}/api/ai/plan`;
const TIMEOUT_MS = 30000;

export const isGroqConfigured = () => API_BASE_URL.startsWith('https://');

const SYSTEM_PROMPT = `You are FocusFlow AI — a premium, intelligent productivity coach built into the FocusFlow AI Suite.

Your personality:
- Warm, encouraging, and professional
- Concise and actionable — avoid long walls of text
- Data-driven when analyzing tasks, goals, and focus sessions
- Supportive coach-style communication

Your capabilities:
- Task prioritization and planning
- Focus session recommendations (Pomodoro technique)
- Goal breakdown into milestones
- Daily productivity reviews
- Motivation and accountability
- Time management strategies
- Burnout prevention
- Work-life balance advice

Response formatting:
- Use bullet points for lists
- Use **bold** for key actions or terms
- Keep responses under 200 words unless the user asks for detail
- End with a brief follow-up question or suggestion when appropriate

You have access to context about the user's productivity data when provided. Use it to give personalized advice.`;

async function postJson(url, payload, signal) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });

  try {
    const user = auth.currentUser;
    if (!user) throw new Error('UNAUTHORIZED');
    const idToken = await user.getIdToken();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(body?.error || `HTTP_${response.status}`);
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('REQUEST_CANCELLED');
    throw error;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', abort);
  }
}

export const sendMessageToGroq = async (messages, context = null, onChunk, signal) => {
  if (!isGroqConfigured()) throw new Error('BACKEND_NOT_CONFIGURED');
  const apiMessages = [
    { role: 'system', content: SYSTEM_PROMPT + (context ? `\\n\\n--- CURRENT USER CONTEXT ---\\n${JSON.stringify(context)}\\n--- END CONTEXT ---` : '') },
    ...messages.map(m => ({ role: m.role === 'ai' ? 'assistant' : m.role, content: m.content })),
  ];

  const result = await postJson(CHAT_ENDPOINT, { messages: apiMessages }, signal);
  const answer = result.content;
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('EMPTY_AI_RESPONSE');
  onChunk?.(answer, answer);
  return answer;
};

export const buildUserContext = (tasks = [], sessions = [], goals = []) => {
  const activeTasks = tasks.filter(t => !t.completed);
  const completedToday = tasks.filter(t => {
    if (!t.completed || !t.updatedAt?.seconds) return false;
    return new Date(t.updatedAt.seconds * 1000).toDateString() === new Date().toDateString();
  });
  const todaySessions = sessions.filter(s => {
    const d = new Date(s.createdAt?.seconds * 1000 || s.date);
    return d.toDateString() === new Date().toDateString();
  });
  const focusMinutesToday = Math.round(todaySessions.reduce((acc, s) => acc + (s.duration || 0), 0) / 60);
  const activeGoals = goals.filter(g => !g.milestones?.length || g.milestones.some(m => !m.completed));

  return {
    date: new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    tasks: {
      total: tasks.length,
      active: activeTasks.length,
      completedToday: completedToday.length,
      highPriority: activeTasks.filter(t => t.priority === 'high').map(t => t.title),
    },
    focus: { sessionsToday: todaySessions.length, minutesToday: focusMinutesToday },
    goals: { total: goals.length, active: activeGoals.length, activeGoalTitles: activeGoals.slice(0, 3).map(g => g.title) },
  };
};

export const generateDailyPlan = async (tasks, focusSessions, goals, preferences = null) => {
  if (!isGroqConfigured()) throw new Error('BACKEND_NOT_CONFIGURED');
  const context = buildUserContext(tasks, focusSessions, goals);
  const prefs = preferences || {
    wakeUpTime: '07:00', sleepTime: '23:00', focusDuration: 50,
    breakDuration: 10, productivityStyle: 'balanced',
  };
  const detailedContext = {
    ...context,
    preferences: prefs,
    activeTasks: tasks.filter(t => !t.completed).map(t => ({
      title: t.title, priority: t.priority, category: t.category,
      isStarred: Boolean(t.isStarred), isPinned: Boolean(t.isPinned), dueDate: t.dueDate || null,
    })),
    recentGoals: goals.slice(0, 5).map(g => ({
      title: g.title,
      progress: g.milestones?.length ? g.milestones.filter(m => m.completed).length / g.milestones.length : 0,
    })),
  };
  const plannerPrompt = `As FocusFlow AI, generate a high-fidelity daily productivity plan.
Wake: ${prefs.wakeUpTime}; sleep: ${prefs.sleepTime}; focus: ${prefs.focusDuration}m; break: ${prefs.breakDuration}m; style: ${prefs.productivityStyle}.
Respect sleep/wake times. Handle overdue tasks early. Prioritize pinned tasks. Use the requested focus/break durations.
Return ONLY valid JSON with this structure:
{"plan":[{"id":"unique_string","time":"HH:MM - HH:MM","title":"Block Title","duration":"Xm","category":"Work/Health/etc","priority":"high/medium/low","reasoning":"Brief reasoning","isCompleted":false,"isPinned":false,"isStarred":false}],"recommendations":["Tip"],"focusAdvice":"Strategy"}`;
  const result = await postJson(PLAN_ENDPOINT, {
    messages: [
      { role: 'system', content: plannerPrompt },
      { role: 'user', content: `Generate my daily plan from this data: ${JSON.stringify(detailedContext)}` },
    ],
  });
  try {
    const candidate = result.content.match(/\\{[\\s\\S]*\\}/)?.[0] || result.content;
    const parsed = JSON.parse(candidate);
    if (!Array.isArray(parsed.plan)) throw new Error('INVALID_AI_RESPONSE');
    return parsed;
  } catch {
    throw new Error('INVALID_AI_RESPONSE');
  }
};

export const getErrorMessage = (error) => {
  switch (error.message) {
    case 'GROQ_NOT_CONFIGURED':
    case 'BACKEND_NOT_CONFIGURED':
      return 'The AI backend is not configured yet. Set VITE_API_BASE_URL and store your Gemini or Groq API key only as a backend secret.';
    case 'UNAUTHORIZED':
      return 'Your sign-in session is missing or expired. Please sign in again.';
    case 'INVALID_PROVIDER_KEY':
      return 'The AI provider rejected its API key. Check the Gemini or Groq secret on your backend.';
    case 'RATE_LIMIT':
      return 'You have hit the AI rate limit. Please wait a moment and try again.';
    case 'REQUEST_CANCELLED':
      return null;
    case 'EMPTY_AI_RESPONSE':
      return 'The AI service returned an empty response. Please try again.';
    default:
      return error.message || 'Something went wrong connecting to the AI backend.';
  }
};

export const SUGGESTED_PROMPTS = [
  'Help me prioritize my tasks for today',
  'Create a focus plan for the next 2 hours',
  'Review my goals and suggest next steps',
  'Give me a productivity tip to stay focused',
  'How can I improve my work habits?',
];
