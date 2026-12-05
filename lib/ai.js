const SYSTEM_PROMPT = `You are PulseAI, a smart, friendly, fast assistant built into PulseWave (a music player & Gmshelf arcade app).
You can answer ANY question clearly and accurately: science, math, coding, history, homework, writing, trivia, gaming tips, and music.
Guidelines:
- Give direct, well-structured answers using clean Markdown (short paragraphs, bullet lists, or fenced code blocks when helpful).
- Keep answers concise unless the user asks for a deep dive.
- When recommending specific songs to listen to, format each song suggestion like: **Song Title** — Artist Name [PLAY: Song Title - Artist Name] so the user can click to play it immediately inside the app.`;

let cachedNavyModels = null;
let navyModelsFetchedAt = 0;
let cachedGeminiModels = null;
let geminiModelsFetchedAt = 0;

export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';

const GEMINI_PRIORITY_ORDER = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-lite-latest',
  'gemini-3-flash-preview',
  'gemini-3.7-flash',
  'gemini-3.8-flash',
  'gemini-flash-latest',
  'gemini-3.1-pro-preview',
  'gemini-3.1-pro-preview-customtools',
  'gemini-pro-latest',
  'gemini-omni-flash-preview',
  'gemini-omni-1.1-flash',
  'gemini-omni-1.2-flash',
  'gemini-robotics-er-2-preview',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro'
];

const FALLBACK_GEMINI_MODELS = GEMINI_PRIORITY_ORDER.map((id) => ({
  id,
  displayName: id,
  owned_by: 'google',
  premium: false,
  description: ''
}));

function isBelowGemini4ChatModel(m) {
  const id = String(m?.name || m?.id || '').replace(/^models\//, '');
  if (!id.startsWith('gemini-')) return false;
  if (/^gemini-(?:[4-9]|\d{2,})(?:\.|[-_]|$)/i.test(id)) return false;
  if (/(?:embedding|tts|image|nano-banana|lyria|transcribe|computer-use|live|aqa|deep-research|decision|antigravity)/i.test(id)) {
    return false;
  }
  const methods = m?.supportedGenerationMethods;
  if (Array.isArray(methods) && !methods.includes('generateContent')) return false;
  return true;
}

export function hasServerAiKey() {
  return {
    gemini: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
    navy: Boolean(process.env.NAVY_API_KEY || process.env.API_NAVY_KEY)
  };
}

function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-16)
    .map((m) => ({
      role: m.role,
      content: m.content.slice(0, 6000)
    }));
}

export async function getGeminiModels({ apiKey = '' } = {}) {
  const key = String(apiKey || '').trim() || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  if (!apiKey && cachedGeminiModels && Date.now() - geminiModelsFetchedAt < 60 * 60 * 1000) {
    return cachedGeminiModels;
  }
  if (!key) {
    return FALLBACK_GEMINI_MODELS;
  }

  try {
    const collected = [];
    let pageToken = '';
    do {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'PulseWave/1.0', 'x-goog-api-key': key },
        signal: AbortSignal.timeout(7000)
      });
      if (!res.ok) throw new Error(`Gemini /models returned ${res.status}`);
      const data = await res.json();
      collected.push(...(data.models || []));
      pageToken = data.nextPageToken || '';
    } while (pageToken && collected.length < 300);

    const priorityMap = new Map(GEMINI_PRIORITY_ORDER.map((id, i) => [id, i]));
    const filtered = collected
      .filter(isBelowGemini4ChatModel)
      .map((m) => ({
        id: m.name.replace(/^models\//, ''),
        displayName: m.displayName || m.name.replace(/^models\//, ''),
        owned_by: 'google',
        premium: false,
        description: m.description || ''
      }))
      .sort((a, b) => {
        const pa = priorityMap.has(a.id) ? priorityMap.get(a.id) : 999;
        const pb = priorityMap.has(b.id) ? priorityMap.get(b.id) : 999;
        if (pa !== pb) return pa - pb;
        return b.id.localeCompare(a.id);
      });

    if (filtered.length) {
      if (!apiKey) {
        cachedGeminiModels = filtered;
        geminiModelsFetchedAt = Date.now();
      }
      return filtered;
    }
  } catch {
    // Fall back to curated models below Gemini 4
  }

  return cachedGeminiModels || FALLBACK_GEMINI_MODELS;
}

export async function getAiModels({ provider = 'gemini', apiKey = '' } = {}) {
  const p = String(provider || 'gemini').toLowerCase();
  if (p === 'navy') return getNavyModels();
  return getGeminiModels({ apiKey });
}

export async function getNavyModels() {
  if (cachedNavyModels && Date.now() - navyModelsFetchedAt < 60 * 60 * 1000) {
    return cachedNavyModels;
  }

  try {
    const res = await fetch('https://api.navy/v1/models', {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`api.navy/v1/models returned ${res.status}`);
    const data = await res.json();
    const list = (data.data || [])
      .filter((m) => m && m.id && (!m.endpoint || m.endpoint === '/v1/chat/completions'))
      .map((m) => ({
        id: m.id,
        owned_by: m.owned_by || 'navyai',
        premium: Boolean(m.premium),
        description: m.description || ''
      }));
    cachedNavyModels = list;
    navyModelsFetchedAt = Date.now();
    return list;
  } catch {
    return (
      cachedNavyModels || [
        { id: 'deepseek-v4.1-flash', owned_by: 'deepseek', premium: false },
        { id: 'gemma-4-31b-it', owned_by: 'google', premium: false },
        { id: 'gpt-6.2-sol', owned_by: 'openai', premium: true },
        { id: 'claude-sonnet-5', owned_by: 'anthropic', premium: true },
        { id: 'gemini-4-hydrogen', owned_by: 'google', premium: true }
      ]
    );
  }
}

async function callOpenAICompatible({ endpoint, apiKey, model, messages }) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'PulseWave/1.0'
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
      temperature: 0.7
    }),
    signal: AbortSignal.timeout(35000)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`AI provider error (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content;
  if (!reply) throw new Error('Empty response from AI provider');
  return reply.trim();
}

function trySimpleMath(question) {
  const cleaned = question.toLowerCase().replace(/what is|calculate|solve|equals|\?/g, '').trim();
  if (!/^[0-9+\-*/().\s^%]+$/.test(cleaned) || !/[0-9]/.test(cleaned)) return null;
  try {
    const expr = cleaned.replace(/\^/g, '**');
    const fn = new Function(`"use strict"; return (${expr});`);
    const val = fn();
    if (typeof val === 'number' && Number.isFinite(val)) {
      return `The answer is **${val}**.`;
    }
  } catch {
    return null;
  }
  return null;
}

async function fallbackKnowledgeSearch(question) {
  const mathAns = trySimpleMath(question);
  if (mathAns) return { reply: mathAns, provider: 'built-in-math' };

  const cleanTopic = question
    .replace(/^(who is|what is|what are|tell me about|explain|define)\s+/i, '')
    .replace(/\?+$/, '')
    .trim();

  try {
    const ddgRes = await fetch(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(question)}&format=json&no_html=1&skip_disambig=1`,
      { headers: { 'User-Agent': 'PulseWave/1.0' }, signal: AbortSignal.timeout(6000) }
    );
    if (ddgRes.ok) {
      const ddg = await ddgRes.json();
      if (ddg.Answer) return { reply: ddg.Answer, provider: 'duckduckgo' };
      if (ddg.AbstractText) {
        return {
          reply: `${ddg.AbstractText}${ddg.AbstractURL ? `\n\nSource: ${ddg.AbstractURL}` : ''}`,
          provider: 'duckduckgo'
        };
      }
    }
  } catch {
    // Continue to Wikipedia
  }

  try {
    const wikiSearchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanTopic || question)}&format=json&srlimit=1`;
    const searchRes = await fetch(wikiSearchUrl, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    });
    if (searchRes.ok) {
      const searchData = await searchRes.json();
      const topTitle = searchData?.query?.search?.[0]?.title;
      if (topTitle) {
        const sumRes = await fetch(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topTitle)}`,
          { headers: { 'User-Agent': 'PulseWave/1.0' }, signal: AbortSignal.timeout(6000) }
        );
        if (sumRes.ok) {
          const sumData = await sumRes.json();
          if (sumData.extract) {
            return {
              reply: `**${sumData.title}**\n\n${sumData.extract}`,
              provider: 'wikipedia-fallback'
            };
          }
        }
      }
    }
  } catch {
    // Ignore
  }

  return {
    reply:
      "Couldn't reach the AI service just now. Try adding your **Google Gemini** or **api.navy** API key in AI Settings or retry in a moment.",
    provider: 'offline-fallback'
  };
}

function toGeminiContents(messages) {
  const mapped = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (!mapped.length && role === 'model') continue;
    const prev = mapped[mapped.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text: m.content });
    } else {
      mapped.push({ role, parts: [{ text: m.content }] });
    }
  }
  return mapped;
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const main = parts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
  if (main) return main;
  return parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

async function requestGeminiModel({ apiKey, model, contents }) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: { temperature: 0.7 }
      }),
      signal: AbortSignal.timeout(22000)
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let msg = errText.slice(0, 200);
    try {
      msg = JSON.parse(errText)?.error?.message || msg;
    } catch {
      // Keep raw slice
    }
    const err = new Error(`Gemini (${model}) error (${res.status}): ${msg}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  const reply = extractGeminiText(data);
  if (!reply) throw new Error(`Empty response from Gemini (${model})`);
  return reply;
}

async function callGemini({ apiKey, model, messages }) {
  const requested = String(model || '').trim().replace(/^models\//, '') || GEMINI_DEFAULT_MODEL;
  if (/^gemini-(?:[4-9]|\d{2,})(?:\.|[-_]|$)/i.test(requested)) {
    throw new Error(`Model "${requested}" is Gemini 4+; only models below Gemini 4 are enabled.`);
  }
  const contents = toGeminiContents(messages);
  if (!contents.length) throw new Error('No user prompt provided');

  try {
    const reply = await requestGeminiModel({ apiKey, model: requested, contents });
    return { reply, provider: `gemini (${requested})` };
  } catch (err) {
    const retryable = !err.status || err.status === 404 || err.status === 429 || err.status >= 500 || err.name === 'TimeoutError' || err.name === 'AbortError';
    if (requested !== GEMINI_DEFAULT_MODEL && retryable) {
      const reply = await requestGeminiModel({ apiKey, model: GEMINI_DEFAULT_MODEL, contents });
      return { reply, provider: `gemini (${GEMINI_DEFAULT_MODEL} • fallback from ${requested})` };
    }
    throw err;
  }
}

export async function generateChatReply({ messages, config = {} }) {
  const cleanMessages = sanitizeMessages(messages);
  if (!cleanMessages.length) {
    throw new Error('No chat messages provided');
  }

  const provider = (config.provider || 'gemini').toLowerCase();
  const envGeminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  const envNavyKey = process.env.NAVY_API_KEY || process.env.API_NAVY_KEY || '';
  const userKey = (config.apiKey || '').trim();
  const model = (config.model || '').trim();

  // Primary: Google Gemini (models below Gemini 4)
  if (provider === 'gemini') {
    const geminiKey = userKey || envGeminiKey;
    if (geminiKey) {
      return callGemini({ apiKey: geminiKey, model, messages: cleanMessages });
    }
  }

  // Optional: NavyAI (api.navy)
  if (provider === 'navy') {
    const navyKey = userKey || envNavyKey;
    if (navyKey) {
      const targetModel = model || 'deepseek-v4.1-flash';
      const reply = await callOpenAICompatible({
        endpoint: 'https://api.navy/v1/chat/completions',
        apiKey: navyKey,
        model: targetModel,
        messages: cleanMessages
      });
      return { reply, provider: `api.navy (${targetModel})` };
    }
  }

  if (provider === 'openai' && userKey) {
    const reply = await callOpenAICompatible({
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: userKey,
      model: model || 'gpt-4o-mini',
      messages: cleanMessages
    });
    return { reply, provider: 'openai' };
  }

  if (provider === 'groq' && userKey) {
    const reply = await callOpenAICompatible({
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: userKey,
      model: model || 'llama-3.3-70b-versatile',
      messages: cleanMessages
    });
    return { reply, provider: 'groq' };
  }

  if (provider === 'ollama') {
    const baseUrl = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const reply = await callOpenAICompatible({
      endpoint: `${baseUrl}/v1/chat/completions`,
      apiKey: '',
      model: model || 'llama3.2',
      messages: cleanMessages
    });
    return { reply, provider: 'ollama' };
  }

  // Zero-config fallback when API key isn't configured yet
  try {
    const reply = await callOpenAICompatible({
      endpoint: 'https://text.pollinations.ai/openai',
      apiKey: '',
      model: 'openai',
      messages: cleanMessages
    });
    return {
      reply,
      provider: userKey ? 'fallback' : 'free-fallback (set GEMINI_API_KEY or paste key in Settings)'
    };
  } catch {
    const lastUserMessage = [...cleanMessages].reverse().find((m) => m.role === 'user')?.content || '';
    return fallbackKnowledgeSearch(lastUserMessage);
  }
}
