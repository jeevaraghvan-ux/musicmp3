const SYSTEM_PROMPT = `You are PulseAI, a smart, friendly, fast assistant built into PulseWave (a music player & Gmshelf arcade app).
You can answer ANY question clearly and accurately: science, math, coding, history, homework, writing, trivia, gaming tips, and music.
Guidelines:
- Give direct, well-structured answers using clean Markdown (short paragraphs, bullet lists, or fenced code blocks when helpful).
- Keep answers concise unless the user asks for a deep dive.
- When recommending specific songs to listen to, format each song suggestion like: **Song Title** — Artist Name [PLAY: Song Title - Artist Name] so the user can click to play it immediately inside the app.`;

let cachedNavyModels = null;
let navyModelsFetchedAt = 0;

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
      "Couldn't reach the AI service just now. Try adding your **api.navy** API key in AI Settings or retry in a moment.",
    provider: 'offline-fallback'
  };
}

export async function generateChatReply({ messages, config = {} }) {
  const cleanMessages = sanitizeMessages(messages);
  if (!cleanMessages.length) {
    throw new Error('No chat messages provided');
  }

  const provider = (config.provider || 'navy').toLowerCase();
  const envNavyKey = process.env.NAVY_API_KEY || process.env.API_NAVY_KEY || '';
  const apiKey = (config.apiKey || '').trim() || (provider === 'navy' ? envNavyKey : '');
  const model = (config.model || '').trim();

  // Primary: NavyAI (api.navy)
  if (provider === 'navy' && apiKey) {
    const targetModel = model || 'deepseek-v4.1-flash';
    const reply = await callOpenAICompatible({
      endpoint: 'https://api.navy/v1/chat/completions',
      apiKey,
      model: targetModel,
      messages: cleanMessages
    });
    return { reply, provider: `api.navy (${targetModel})` };
  }

  if (provider === 'openai' && apiKey) {
    const reply = await callOpenAICompatible({
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey,
      model: model || 'gpt-4o-mini',
      messages: cleanMessages
    });
    return { reply, provider: 'openai' };
  }

  if (provider === 'groq' && apiKey) {
    const reply = await callOpenAICompatible({
      endpoint: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey,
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

  // Zero-config fallback when api.navy key isn't entered yet
  try {
    const reply = await callOpenAICompatible({
      endpoint: 'https://text.pollinations.ai/openai',
      apiKey: '',
      model: 'openai',
      messages: cleanMessages
    });
    return {
      reply,
      provider: apiKey ? 'fallback' : 'free-fallback (add api.navy key in Settings for 112 models)'
    };
  } catch {
    const lastUserMessage = [...cleanMessages].reverse().find((m) => m.role === 'user')?.content || '';
    return fallbackKnowledgeSearch(lastUserMessage);
  }
}
