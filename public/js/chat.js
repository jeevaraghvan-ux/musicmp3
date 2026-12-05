const CHAT_STORAGE_KEY = 'pulsewave_chat_history_v1';
const AI_CONFIG_KEY = 'pulsewave_ai_config_v1';

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdownLite(rawText) {
  let text = escapeHtml(rawText || '');

  text = text.replace(/```(\w*)\n([\s\S]*?)```/g, (_, _lang, code) => {
    return `<pre><code>${code.trim()}</code></pre>`;
  });

  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');

  text = text.replace(/\[PLAY:\s*([^\]]+)\]/gi, (_, songQuery) => {
    const clean = songQuery.trim();
    return `<button type="button" class="chat-play-song-btn" data-play-query="${escapeHtml(clean)}">▶ Play "${escapeHtml(clean)}"</button>`;
  });

  const parts = text.split(/(<pre>[\s\S]*?<\/pre>)/g);
  return parts
    .map((part) => (part.startsWith('<pre>') ? part : part.replace(/\n/g, '<br>')))
    .join('');
}

function applyTwemoji(el) {
  if (window.twemoji && el) {
    window.twemoji.parse(el, {
      folder: 'svg',
      ext: '.svg',
      base: 'https://cdn.jsdelivr.net/gh/jdecked/twemoji@latest/assets/'
    });
  }
}

export function initChat({ onPlaySongQuery, showToast }) {
  const messagesEl = document.getElementById('chat-messages');
  const formEl = document.getElementById('chat-form');
  const inputEl = document.getElementById('chat-input');
  const clearBtn = document.getElementById('btn-clear-chat');
  const providerLabelEl = document.getElementById('chat-provider-label');
  const quickModelSelect = document.getElementById('chat-quick-model');

  // Emojibase picker elements
  const emojiToggleBtn = document.getElementById('btn-emoji-picker');
  const emojiPopover = document.getElementById('emoji-popover');
  const emojiSearchInput = document.getElementById('emoji-search-input');
  const emojiGridEl = document.getElementById('emoji-grid');

  const settingsBtn = document.getElementById('btn-ai-settings');
  const settingsModal = document.getElementById('ai-settings-modal');
  const closeSettingsBtn = document.getElementById('btn-close-ai-settings');
  const saveSettingsBtn = document.getElementById('btn-save-ai-settings');
  const providerSelect = document.getElementById('ai-provider-select');
  const apiKeyInput = document.getElementById('ai-apikey-input');
  const modelInput = document.getElementById('ai-model-input');
  const keyWrap = document.getElementById('ai-key-wrap');

  let history = loadHistory();
  let config = loadConfig();
  let hasServerGeminiKey = false;
  let hasServerNavyKey = false;
  let busy = false;
  let emojiList = null;

  function loadHistory() {
    try {
      const saved = JSON.parse(localStorage.getItem(CHAT_STORAGE_KEY) || '[]');
      if (Array.isArray(saved) && saved.length) return saved;
    } catch {
      // ignore
    }
    return [
      {
        role: 'assistant',
        content:
          "Hey! I'm **PulseAI** powered by **Google Gemini** (all models below Gemini 4). Ask me anything — coding, science, math, homework, trivia, or song recommendations! ✨🎵"
      }
    ];
  }

  function saveHistory() {
    try {
      localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(history.slice(-30)));
    } catch {
      // ignore
    }
  }

  function loadConfig() {
    try {
      const parsed = JSON.parse(localStorage.getItem(AI_CONFIG_KEY) || '{}') || {};
      // Upgrade older unconfigured Navy defaults to Google Gemini
      if (parsed.provider === 'navy' && !String(parsed.apiKey || '').trim()) {
        return { provider: 'gemini', model: 'gemini-3.5-flash-lite' };
      }
      return { provider: 'gemini', model: 'gemini-3.5-flash-lite', ...parsed };
    } catch {
      return { provider: 'gemini', model: 'gemini-3.5-flash-lite' };
    }
  }

  function updateProviderBadge() {
    const p = config.provider || 'gemini';
    if (p === 'gemini') {
      const hasKey = Boolean(config.apiKey || hasServerGeminiKey);
      const m = config.model || 'gemini-3.5-flash-lite';
      providerLabelEl.textContent = hasKey
        ? `Google Gemini • ${m}`
        : `Google Gemini (set GEMINI_API_KEY or paste key in Settings)`;
      return;
    }
    if (p === 'navy') {
      const hasKey = Boolean(config.apiKey || hasServerNavyKey);
      const m = config.model || 'deepseek-v4.1-flash';
      providerLabelEl.textContent = hasKey
        ? `api.navy • ${m}`
        : `api.navy ready (using free fallback until key is added in Settings)`;
      return;
    }
    const map = {
      free: 'Free Fallback AI • Ready for any question',
      openai: `OpenAI (${config.model || 'gpt-4o-mini'})`,
      groq: `Groq (${config.model || 'llama-3.3-70b-versatile'})`,
      ollama: `Local Ollama (${config.model || 'llama3.2'})`
    };
    providerLabelEl.textContent = map[p] || map.free;
  }

  async function loadModelsForProvider(targetProvider = config.provider || 'gemini') {
    const p = targetProvider === 'navy' ? 'navy' : 'gemini';
    if (quickModelSelect) {
      quickModelSelect.style.display = config.provider === 'gemini' || config.provider === 'navy' || !config.provider ? '' : 'none';
    }
    try {
      const headers = config.apiKey && config.provider === p ? { 'x-ai-key': config.apiKey } : {};
      const res = await fetch(`/api/ai/models?provider=${encodeURIComponent(p)}`, { headers });
      const data = await res.json();
      hasServerGeminiKey = Boolean(data.hasGeminiKey);
      hasServerNavyKey = Boolean(data.hasNavyKey);
      const models = Array.isArray(data.models) ? data.models : [];
      if (quickModelSelect && models.length) {
        const list = p === 'navy' ? [...models].sort((a, b) => Number(a.premium) - Number(b.premium)) : models;
        quickModelSelect.innerHTML = list
          .map((m) => {
            const label =
              p === 'gemini' && m.displayName && m.displayName !== m.id
                ? `${m.displayName} (${m.id})`
                : `${m.id}${m.premium ? ' ★' : ''}`;
            return `<option value="${escapeHtml(m.id)}">${escapeHtml(label)}</option>`;
          })
          .join('');
        if (config.model && list.some((m) => m.id === config.model)) {
          quickModelSelect.value = config.model;
        } else if (list[0]?.id) {
          quickModelSelect.value = list[0].id;
          if ((config.provider || 'gemini') === p) {
            config.model = list[0].id;
          }
        }
      }
      updateProviderBadge();
    } catch {
      updateProviderBadge();
    }
  }

  function renderMessages() {
    messagesEl.innerHTML = history
      .map((msg) => {
        const html =
          msg.role === 'user'
            ? escapeHtml(msg.content).replace(/\n/g, '<br>')
            : renderMarkdownLite(msg.content);
        return `<div class="chat-msg ${msg.role}">${html}</div>`;
      })
      .join('');
    applyTwemoji(messagesEl);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  /* ---------- Emojibase Picker ---------- */
  async function loadEmojibase() {
    if (emojiList) return emojiList;
    emojiGridEl.innerHTML = '<div class="muted" style="grid-column:1/-1;font-size:0.8rem;">Loading Emojibase...</div>';
    try {
      const [compactRes, shortRes] = await Promise.all([
        fetch('https://cdn.jsdelivr.net/npm/emojibase-data@15.3.2/en/compact.json'),
        fetch('https://cdn.jsdelivr.net/npm/emojibase-data@15.3.2/en/shortcodes/emojibase.json')
      ]);
      const compact = await compactRes.json();
      const shortcodes = shortRes.ok ? await shortRes.json() : {};
      emojiList = compact
        .filter((e) => e.unicode && e.label)
        .map((e) => {
          const sc = shortcodes[e.hexcode];
          const scList = Array.isArray(sc) ? sc : sc ? [sc] : [];
          return {
            unicode: e.unicode,
            label: e.label.toLowerCase(),
            shortcodes: scList.join(' '),
            searchText: `${e.label} ${scList.join(' ')} ${(e.tags || []).join(' ')}`.toLowerCase()
          };
        });
    } catch {
      emojiList = ['😀', '😂', '😍', '🔥', '🎵', '🎶', '🎧', '🎮', '✨', '🚀', '💜', '👍', '🎉', '💡'].map(
        (u) => ({ unicode: u, label: u, shortcodes: '', searchText: u })
      );
    }
    return emojiList;
  }

  function renderEmojiGrid(filter = '') {
    if (!emojiList) return;
    const q = filter.trim().toLowerCase().replace(/^:/, '').replace(/:$/, '');
    const items = q
      ? emojiList.filter((e) => e.searchText.includes(q)).slice(0, 72)
      : emojiList.slice(0, 72);

    if (!items.length) {
      emojiGridEl.innerHTML = '<div class="muted" style="grid-column:1/-1;font-size:0.8rem;">No matching emoji</div>';
      return;
    }

    emojiGridEl.innerHTML = items
      .map(
        (e) =>
          `<button type="button" class="emoji-cell" data-unicode="${escapeHtml(e.unicode)}" title="${escapeHtml(e.label)}${e.shortcodes ? ` (:${escapeHtml(e.shortcodes.split(' ')[0])}:)` : ''}">${e.unicode}</button>`
      )
      .join('');
    applyTwemoji(emojiGridEl);
  }

  emojiToggleBtn?.addEventListener('click', async () => {
    const isOpen = emojiPopover.classList.toggle('open');
    if (isOpen) {
      await loadEmojibase();
      renderEmojiGrid(emojiSearchInput.value);
      emojiSearchInput.focus();
    }
  });

  emojiSearchInput?.addEventListener('input', () => {
    renderEmojiGrid(emojiSearchInput.value);
  });

  emojiGridEl?.addEventListener('click', (e) => {
    const cell = e.target.closest('.emoji-cell');
    if (!cell) return;
    const u = cell.dataset.unicode;
    const start = inputEl.selectionStart ?? inputEl.value.length;
    const end = inputEl.selectionEnd ?? inputEl.value.length;
    inputEl.value = inputEl.value.slice(0, start) + u + inputEl.value.slice(end);
    inputEl.focus();
    const pos = start + u.length;
    inputEl.setSelectionRange(pos, pos);
    emojiPopover.classList.remove('open');
  });

  document.addEventListener('click', (e) => {
    if (emojiPopover?.classList.contains('open') && !e.target.closest('.emoji-picker-anchor')) {
      emojiPopover.classList.remove('open');
    }
  });

  async function sendQuestion(questionText) {
    const trimmed = questionText.trim();
    if (!trimmed || busy) return;

    busy = true;
    inputEl.value = '';
    inputEl.style.height = 'auto';

    history.push({ role: 'user', content: trimmed });
    saveHistory();
    renderMessages();

    const typingDiv = document.createElement('div');
    typingDiv.className = 'chat-msg assistant';
    typingDiv.textContent = 'Thinking...';
    messagesEl.appendChild(typingDiv);
    messagesEl.scrollTop = messagesEl.scrollHeight;

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: history.filter((m) => m.role === 'user' || m.role === 'assistant'),
          config
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Chat request failed');

      history.push({ role: 'assistant', content: data.reply });
      saveHistory();
      renderMessages();
      if (data.provider) {
        providerLabelEl.textContent = `${data.provider}`;
      }
    } catch (err) {
      typingDiv.remove();
      history.push({
        role: 'assistant',
        content: `Sorry, something went wrong: ${err.message}`
      });
      renderMessages();
      showToast('AI reply failed — check your API key or connection');
    } finally {
      busy = false;
    }
  }

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    sendQuestion(inputEl.value);
  });

  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendQuestion(inputEl.value);
    }
  });

  inputEl.addEventListener('input', () => {
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(120, inputEl.scrollHeight)}px`;
  });

  quickModelSelect?.addEventListener('change', () => {
    config.model = quickModelSelect.value;
    if (config.provider !== 'gemini' && config.provider !== 'navy') {
      config.provider = 'gemini';
    }
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(config));
    updateProviderBadge();
  });

  document.getElementById('chat-starter-prompts').addEventListener('click', (e) => {
    const chip = e.target.closest('.prompt-chip');
    if (chip?.dataset.prompt) {
      sendQuestion(chip.dataset.prompt);
    }
  });

  messagesEl.addEventListener('click', (e) => {
    const playBtn = e.target.closest('.chat-play-song-btn');
    if (playBtn?.dataset.playQuery && onPlaySongQuery) {
      onPlaySongQuery(playBtn.dataset.playQuery);
    }
  });

  clearBtn.addEventListener('click', () => {
    history = [
      {
        role: 'assistant',
        content: 'Started a fresh chat! What would you like to ask? ✨'
      }
    ];
    saveHistory();
    renderMessages();
  });

  function toggleKeyField() {
    const p = providerSelect.value;
    keyWrap.style.display = p === 'free' || p === 'ollama' ? 'none' : 'flex';
  }

  settingsBtn.addEventListener('click', () => {
    providerSelect.value = config.provider || 'gemini';
    apiKeyInput.value = config.apiKey || '';
    modelInput.value = config.model || 'gemini-3.5-flash-lite';
    toggleKeyField();
    settingsModal.classList.add('open');
  });

  providerSelect.addEventListener('change', toggleKeyField);
  closeSettingsBtn.addEventListener('click', () => settingsModal.classList.remove('open'));
  settingsModal.addEventListener('click', (e) => {
    if (e.target === settingsModal) settingsModal.classList.remove('open');
  });

  saveSettingsBtn.addEventListener('click', () => {
    const nextProvider = providerSelect.value;
    const defaultModel = nextProvider === 'gemini' ? 'gemini-3.5-flash-lite' : nextProvider === 'navy' ? 'deepseek-v4.1-flash' : '';
    let nextModel = modelInput.value.trim() || defaultModel;
    if (nextProvider === 'gemini' && !nextModel.startsWith('gemini-')) {
      nextModel = 'gemini-3.5-flash-lite';
    }
    config = {
      provider: nextProvider,
      apiKey: apiKeyInput.value.trim(),
      model: nextModel
    };
    localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(config));
    loadModelsForProvider(nextProvider);
    settingsModal.classList.remove('open');
    showToast('AI Settings saved');
  });

  updateProviderBadge();
  renderMessages();
  loadModelsForProvider(config.provider || 'gemini');
}
