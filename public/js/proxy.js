const PROXY_SETTINGS_KEY = 'pulsewave_proxy_settings_v1';

function defaultWispUrl() {
  const isLocal =
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1' ||
    location.hostname === '[::1]';
  if (isLocal) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/wisp/`;
  }
  // Public holyWisp relay for serverless hosts like Vercel (editable in Proxy UI)
  return 'wss://holywisp.fracit.al/';
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROXY_SETTINGS_KEY) || '{}') || {};
    return {
      engine: saved.engine || 'scramjet',
      transport: saved.transport || 'epoxy',
      wispUrl: saved.wispUrl || defaultWispUrl()
    };
  } catch {
    return {
      engine: 'scramjet',
      transport: 'epoxy',
      wispUrl: defaultWispUrl()
    };
  }
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[data-proxy-src="${src}"]`)) {
      resolve();
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.dataset.proxySrc = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

function normalizeTargetUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'https://duckduckgo.com';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+([/:?#].*)?$/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

export function initProxy({ showToast }) {
  const formEl = document.getElementById('proxy-url-form');
  const urlInput = document.getElementById('proxy-url-input');
  const engineSelect = document.getElementById('proxy-engine-select');
  const transportSelect = document.getElementById('proxy-transport-select');
  const wispInput = document.getElementById('proxy-wisp-input');
  const statusEl = document.getElementById('proxy-status-badge');
  const stageEl = document.getElementById('proxy-frame-stage');
  const backBtn = document.getElementById('proxy-back-btn');
  const fwdBtn = document.getElementById('proxy-fwd-btn');
  const reloadBtn = document.getElementById('proxy-reload-btn');
  const fsBtn = document.getElementById('proxy-fs-btn');

  if (!formEl || !stageEl) return;

  let settings = loadSettings();
  let activeFrame = null;
  let controllerKey = '';
  let activeController = null;

  engineSelect.value = settings.engine;
  transportSelect.value = settings.transport;
  wispInput.value = settings.wispUrl;

  function saveSettings() {
    settings = {
      engine: engineSelect.value,
      transport: transportSelect.value,
      wispUrl: wispInput.value.trim() || defaultWispUrl()
    };
    localStorage.setItem(PROXY_SETTINGS_KEY, JSON.stringify(settings));
  }

  function setStatus(text, ok = true) {
    statusEl.textContent = text;
    statusEl.className = `proxy-status-badge ${ok ? 'ok' : 'warn'}`;
  }

  async function buildTransport() {
    const wisp = settings.wispUrl;
    if (settings.transport === 'libcurl') {
      const mod = await import('/vendor/proxy/libcurl.mjs');
      const Libcurl = mod.default || mod.LibcurlClient;
      return new Libcurl({ wisp });
    }
    const mod = await import('/vendor/proxy/epoxy.mjs');
    const Epoxy = mod.default;
    return new Epoxy({ wisp });
  }

  async function ensureController() {
    if (!('serviceWorker' in navigator)) {
      throw new Error('Service Workers require HTTPS or localhost');
    }

    const desiredKey = `${settings.engine}|${settings.transport}|${settings.wispUrl}`;
    if (activeController && controllerKey === desiredKey) {
      return activeController;
    }

    setStatus(`Booting ${settings.engine} (${settings.transport})...`, true);
    const transport = await buildTransport();

    if (settings.engine === 'stomp') {
      const stompMod = await import('/vendor/stomp/controller.mjs');
      const StompController = stompMod.default;
      const controller = new StompController({
        serviceworker: StompController.register('/vendor/stomp/'),
        transport,
        directory: '/vendor/stomp/',
        codec: 'xor'
      });
      await controller.wait();
      activeController = controller;
      controllerKey = desiredKey;
      setStatus(`Stomp + ${settings.transport} ready`, true);
      return controller;
    }

    // Scramjet engine + ScramjetController
    await loadScriptOnce('/vendor/scramjet/scramjet.js');
    await loadScriptOnce('/vendor/controller/controller.api.js');

    const reg = await navigator.serviceWorker.register('/sw-scramjet.js', {
      scope: '/~/sj/'
    });
    await navigator.serviceWorker.ready;
    const sw = reg.active || reg.waiting || reg.installing;
    if (!sw) throw new Error('Scramjet service worker did not activate');

    const { Controller } = window.$scramjetController;
    const controller = new Controller({
      serviceworker: sw,
      transport,
      config: {
        prefix: '/~/sj/',
        scramjetPath: '/vendor/scramjet/scramjet.js',
        injectPath: '/vendor/controller/controller.inject.js',
        wasmPath: '/vendor/scramjet/scramjet.wasm'
      }
    });
    await controller.wait();
    activeController = controller;
    controllerKey = desiredKey;
    setStatus(`Scramjet + ${settings.transport} ready`, true);
    return controller;
  }

  async function navigate(rawInput) {
    const targetUrl = normalizeTargetUrl(rawInput);
    urlInput.value = targetUrl;
    saveSettings();

    try {
      const controller = await ensureController();
      stageEl.innerHTML = '';
      const iframe = document.createElement('iframe');
      iframe.className = 'proxy-iframe';
      iframe.allow = 'autoplay; fullscreen; clipboard-read; clipboard-write';
      stageEl.appendChild(iframe);

      activeFrame = controller.createFrame(iframe);
      activeFrame.go(targetUrl);
      setStatus(`${settings.engine} • ${new URL(targetUrl).hostname}`, true);
    } catch (err) {
      setStatus(`Proxy error: ${err.message}`, false);
      showToast(`Proxy notice: ${err.message}`);
      stageEl.innerHTML = `<div class="proxy-empty-state">
        <h3>Could not initialize ${settings.engine}</h3>
        <p class="muted">${err.message}</p>
        <p class="muted" style="font-size:0.82rem;">Tip: Check your Wisp server URL or switch between Scramjet / Stomp and Epoxy / Libcurl above.</p>
      </div>`;
    }
  }

  formEl.addEventListener('submit', (e) => {
    e.preventDefault();
    navigate(urlInput.value);
  });

  [engineSelect, transportSelect, wispInput].forEach((el) => {
    el.addEventListener('change', () => {
      saveSettings();
      activeController = null;
      controllerKey = '';
      setStatus(`${settings.engine} (${settings.transport}) configured`, true);
    });
  });

  document.querySelectorAll('[data-proxy-bookmark]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.proxyBookmark));
  });

  backBtn?.addEventListener('click', () => activeFrame?.back?.());
  fwdBtn?.addEventListener('click', () => activeFrame?.forward?.());
  reloadBtn?.addEventListener('click', () => activeFrame?.reload?.());
  fsBtn?.addEventListener('click', () => {
    const iframe = stageEl.querySelector('iframe');
    if (iframe?.requestFullscreen) iframe.requestFullscreen().catch(() => {});
  });

  setStatus(`${settings.engine} + ${settings.transport} ready`, true);
}
