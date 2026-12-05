import { MiniVisualizer } from './visualizer.js?v=20261205r7';
import { initGames } from './games.js?v=20261205r7';
import { initChat } from './chat.js?v=20261205r7';
import { initBackgrounds } from './backgrounds.js?v=20261205r7';
import { initProxy } from './proxy.js?v=20261205r7';

const LIB_STORAGE_KEY = 'pulsewave_library_v1';
const ONEKO_KEY = 'pulsewave_oneko_v1';
const CUSTOM_DL_KEY = 'pulsewave_custom_dl_server_v1';

let dlPillTimer = null;
function setDownloadPill(text, autoHideMs = 0) {
  const pill = document.getElementById('dl-progress-pill');
  if (!pill) return;
  if (dlPillTimer) {
    clearTimeout(dlPillTimer);
    dlPillTimer = null;
  }
  if (!text) {
    pill.style.display = 'none';
    return;
  }
  pill.textContent = text;
  pill.style.display = 'block';
  if (autoHideMs > 0) {
    dlPillTimer = setTimeout(() => {
      pill.style.display = 'none';
    }, autoHideMs);
  }
}

function getDownloadBaseUrl() {
  const custom = (localStorage.getItem(CUSTOM_DL_KEY) || '').trim().replace(/\/+$/, '');
  return custom || '';
}

function withTimeout(promise, ms, label = 'Request timed out') {
  return new Promise((resolve, reject) => {
    const id = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (v) => {
        clearTimeout(id);
        resolve(v);
      },
      (err) => {
        clearTimeout(id);
        reject(err);
      }
    );
  });
}

function loadExternalScript(src, timeoutMs = 6000) {
  return withTimeout(
    new Promise((resolve, reject) => {
      if (document.querySelector(`script[data-ext-src="${src}"]`)) {
        resolve();
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.dataset.extSrc = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    }),
    timeoutMs,
    `Timed out loading ${src}`
  );
}

function looksLikeAudioBuffer(buf) {
  if (!buf || buf.byteLength < 8192) return false;
  const b = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
  // Reject HTML / JSON / plain text pages
  if (b[0] === 0x3c || b[0] === 0x7b) return false;
  // MP4/M4A ftyp box at offset 4
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return true;
  // ID3 MP3 or ADTS/MPEG frame sync
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true;
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return true;
  // Ogg / WebM / RIFF / FLAC
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return true;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true;
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return true;
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return true;
  return true;
}

async function fetchDirectUrlWithProgress(url, onProgress) {
  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(new Error('Mirror timeout')), 10000);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(headerTimer);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
    throw new Error(`Invalid content-type: ${ct}`);
  }

  const total = Number(res.headers.get('content-length') || 0);
  if (!res.body) {
    const buf = await res.arrayBuffer();
    if (!looksLikeAudioBuffer(buf)) throw new Error('Invalid audio payload');
    return buf;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (total > 0) {
      onProgress?.(Math.min(99, Math.round((loaded / total) * 100)));
    }
  }

  const out = new Uint8Array(loaded);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  if (!looksLikeAudioBuffer(out.buffer)) throw new Error('Mirror returned non-audio response');
  return out.buffer;
}

let epoxyDlClient = null;

async function ensureEpoxyClient() {
  if (epoxyDlClient) return epoxyDlClient;
  const mod = await withTimeout(import('/vendor/proxy/epoxy.mjs'), 6000, 'Epoxy module load timed out');
  const Epoxy = mod.default;
  const savedProxy = (() => {
    try {
      return JSON.parse(localStorage.getItem('pulsewave_proxy_settings_v1') || '{}');
    } catch {
      return {};
    }
  })();
  const wisp = savedProxy.wispUrl || 'wss://holywisp.fracit.al/';
  const client = new Epoxy({ wisp });
  try {
    await withTimeout(client.init(), 7000, 'Wisp connection timed out');
    epoxyDlClient = client;
    return client;
  } catch (err) {
    epoxyDlClient = null;
    throw err;
  }
}

async function fetchViaWispEpoxy(targetUrl) {
  const client = await ensureEpoxyClient();
  let currentUrl = targetUrl;

  for (let hop = 0; hop < 6; hop++) {
    const resp = await withTimeout(
      client.request(new URL(currentUrl), 'GET', null, [['user-agent', navigator.userAgent]], undefined),
      10000,
      'Wisp request timed out'
    );
    if (!resp) throw new Error('Empty Wisp response');

    if (resp.status >= 300 && resp.status < 400) {
      const loc = new Headers(resp.headers || []).get('location');
      if (!loc) throw new Error(`Redirect ${resp.status} missing Location`);
      currentUrl = new URL(loc, currentUrl).href;
      continue;
    }

    if (resp.status >= 400) {
      throw new Error(`Wisp proxy HTTP ${resp.status}`);
    }

    const r = new Response(resp.body, { status: resp.status });
    const buf = await withTimeout(r.arrayBuffer(), 20000, 'Audio download stream timed out');
    if (!looksLikeAudioBuffer(buf)) throw new Error('Wisp returned non-audio payload');
    return buf;
  }
  throw new Error('Too many redirects');
}

async function resolveVideoIdInBrowser(baseUrl, params) {
  let vid = params.get('videoId');
  if (vid) return vid;

  const q = params.get('q') || '';
  try {
    const res = await fetch(`${baseUrl}/api/resolve?q=${encodeURIComponent(q)}`, {
      signal: AbortSignal.timeout(5000)
    });
    if (res.ok) {
      const data = await res.json();
      if (data.videoId) return data.videoId;
    }
  } catch {
    // Try direct browser Invidious search
  }

  try {
    const inv = await fetch(
      `https://yt.chocolatemoo53.com/api/v1/search?q=${encodeURIComponent(`${q} audio`)}&type=video`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (inv.ok) {
      const list = await inv.json();
      if (Array.isArray(list) && list[0]?.videoId) return list[0].videoId;
    }
  } catch {
    // Ignore
  }
  return '';
}

async function fetchAudioViaClientWisp(baseUrl, params, onStatus) {
  onStatus?.('Switching to Wisp relay...');
  const vid = await resolveVideoIdInBrowser(baseUrl, params);
  if (!vid) throw new Error('Could not find track audio source');

  const hosts = ['yt.chocolatemoo53.com', 'inv.nadeko.net'];
  for (const host of hosts) {
    try {
      const infoRes = await fetch(
        `https://${host}/api/v1/videos/${encodeURIComponent(vid)}?local=true&fields=adaptiveFormats`,
        { signal: AbortSignal.timeout(5000) }
      );
      if (infoRes.ok) {
        const info = await infoRes.json();
        const af = (info.adaptiveFormats || []).find((f) => f.url && (f.type || '').includes('audio/mp4'));
        if (af?.url) {
          const buf = await fetchViaWispEpoxy(af.url);
          return { buffer: buf, audioFormat: 'mp4' };
        }
      }
    } catch {
      // Try proxied latest_version through Wisp
    }
    const fallbackUrl =
      host === 'yt.chocolatemoo53.com'
        ? `https://yt-comp1.chocolatemoo53.com/companion/latest_version?id=${encodeURIComponent(vid)}&itag=140&local=true`
        : `https://${host}/latest_version?id=${encodeURIComponent(vid)}&itag=140&local=true`;
    try {
      const buf = await fetchViaWispEpoxy(fallbackUrl);
      return { buffer: buf, audioFormat: 'mp4' };
    } catch {
      // Try next host
    }
  }
  throw new Error('Could not download audio from any mirror');
}

async function fetchViaServerDownload(baseUrl, params, onProgress) {
  const CHUNK_SIZE = 2 * 1024 * 1024;
  const firstRes = await fetch(`${baseUrl}/api/download?${params.toString()}`, {
    headers: { Range: `bytes=0-${CHUNK_SIZE - 1}` },
    signal: AbortSignal.timeout(9000)
  });
  if (!firstRes.ok && firstRes.status !== 206) {
    throw new Error(`Server download HTTP ${firstRes.status}`);
  }

  const audioFormat = (firstRes.headers.get('x-audio-format') || '').toLowerCase();
  const resolvedVid = firstRes.headers.get('x-video-id');
  if (resolvedVid && !params.get('videoId')) {
    params.set('videoId', resolvedVid);
  }

  const contentRange = firstRes.headers.get('content-range') || '';
  const match = /^bytes\s+\d+-(\d+)\/(\d+)$/i.exec(contentRange);

  if (firstRes.status === 200 || !match) {
    const buf = await firstRes.arrayBuffer();
    if (!looksLikeAudioBuffer(buf)) throw new Error('Invalid server audio');
    return { buffer: buf, audioFormat };
  }

  const endByte = Number(match[1]);
  const totalBytes = Number(match[2]);
  const parts = [new Uint8Array(await firstRes.arrayBuffer())];
  let offset = endByte + 1;
  onProgress?.(Math.min(99, Math.round((offset / totalBytes) * 100)));

  while (offset < totalBytes) {
    const nextEnd = Math.min(offset + CHUNK_SIZE - 1, totalBytes - 1);
    const r = await fetch(`${baseUrl}/api/download?${params.toString()}`, {
      headers: { Range: `bytes=${offset}-${nextEnd}` },
      signal: AbortSignal.timeout(9000)
    });
    if (!r.ok && r.status !== 206) throw new Error(`Chunk HTTP ${r.status}`);
    parts.push(new Uint8Array(await r.arrayBuffer()));
    offset = nextEnd + 1;
    onProgress?.(Math.min(99, Math.round((offset / totalBytes) * 100)));
  }

  const combined = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let pos = 0;
  for (const p of parts) {
    combined.set(p, pos);
    pos += p.byteLength;
  }
  return { buffer: combined.buffer, audioFormat };
}

async function fetchDownloadBuffer(baseUrl, params, onProgress, onStatus) {
  let info = null;
  try {
    const infoRes = await fetch(`${baseUrl}/api/download-info?${params.toString()}`, {
      signal: AbortSignal.timeout(6000)
    });
    if (infoRes.ok) info = await infoRes.json();
  } catch {
    // Proceed to direct / server fallback
  }

  // Local / VPS server with yt-dlp + ffmpeg: get pre-tagged 320kbps MP3 directly
  if (info?.mode === 'mp3') {
    return fetchViaServerDownload(baseUrl, params, onProgress);
  }

  // Serverless (Vercel): 1) Try direct browser fetch to CORS-enabled CDN URLs (no Vercel timeout/limit!)
  if (info?.videoId && !params.get('videoId')) {
    params.set('videoId', info.videoId);
  }
  const directCandidates = [...(info?.directUrls || [])];
  if (!directCandidates.length) {
    const vid = await resolveVideoIdInBrowser(baseUrl, params);
    if (vid) {
      if (!params.get('videoId')) params.set('videoId', vid);
      for (const comp of ['yt-comp1', 'yt-comp2', 'yt-comp3', 'yt-comp5']) {
        directCandidates.push(
          `https://${comp}.chocolatemoo53.com/companion/latest_version?id=${encodeURIComponent(vid)}&itag=140&local=true`
        );
      }
    }
  }
  for (const directUrl of directCandidates) {
    try {
      const buf = await fetchDirectUrlWithProgress(directUrl, onProgress);
      return { buffer: buf, audioFormat: 'mp4' };
    } catch {
      // Try next direct URL
    }
  }

  // 2) Try server /api/download chunked proxy
  try {
    return await fetchViaServerDownload(baseUrl, params, onProgress);
  } catch {
    // 3) Final fallback: client-side Epoxy/Wisp relay
    return fetchAudioViaClientWisp(baseUrl, params, onStatus);
  }
}

function floatToInt16(floatArr) {
  const out = new Int16Array(floatArr.length);
  for (let i = 0; i < floatArr.length; i++) {
    const s = Math.max(-1, Math.min(1, floatArr[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function createMp3WorkerSource() {
  const lameUrl = `${location.origin}/vendor/lame/lame.min.js`;
  return `
self.onmessage = function(e) {
  try {
    importScripts(${JSON.stringify(lameUrl)});
    var d = e.data;
    var left = new Int16Array(d.left);
    var right = d.channels > 1 ? new Int16Array(d.right) : left;
    var enc = new lamejs.Mp3Encoder(d.channels, d.sampleRate, 192);
    var chunks = [];
    var block = 1152 * 100;
    var total = left.length || 1;
    for (var i = 0; i < left.length; i += block) {
      var l = left.subarray(i, i + block);
      var r = right.subarray(i, i + block);
      var buf = d.channels > 1 ? enc.encodeBuffer(l, r) : enc.encodeBuffer(l);
      if (buf.length > 0) chunks.push(new Uint8Array(buf));
      self.postMessage({ type: 'progress', pct: Math.min(99, Math.round((i / total) * 100)) });
    }
    var end = enc.flush();
    if (end.length > 0) chunks.push(new Uint8Array(end));
    var totalLen = 0;
    for (var j = 0; j < chunks.length; j++) totalLen += chunks[j].byteLength;
    var out = new Uint8Array(totalLen);
    var pos = 0;
    for (var k = 0; k < chunks.length; k++) {
      out.set(chunks[k], pos);
      pos += chunks[k].byteLength;
    }
    self.postMessage({ type: 'done', buffer: out.buffer }, [out.buffer]);
  } catch (err) {
    self.postMessage({ type: 'error', error: err && err.message ? err.message : String(err) });
  }
};
`;
}

function encodeMp3InWorker(left, right, channels, sampleRate, onProgress) {
  return new Promise((resolve, reject) => {
    const blobUrl = URL.createObjectURL(
      new Blob([createMp3WorkerSource()], { type: 'application/javascript' })
    );
    const worker = new Worker(blobUrl);
    const cleanup = () => {
      worker.terminate();
      URL.revokeObjectURL(blobUrl);
    };
    const timeoutId = setTimeout(() => {
      cleanup();
      reject(new Error('MP3 encoding timed out'));
    }, 60000);

    worker.onmessage = (ev) => {
      const msg = ev.data;
      if (msg.type === 'progress') {
        onProgress?.(msg.pct);
      } else if (msg.type === 'done') {
        clearTimeout(timeoutId);
        cleanup();
        resolve(msg.buffer);
      } else if (msg.type === 'error') {
        clearTimeout(timeoutId);
        cleanup();
        reject(new Error(msg.error));
      }
    };
    worker.onerror = (err) => {
      clearTimeout(timeoutId);
      cleanup();
      reject(new Error(err.message || 'MP3 Worker failed'));
    };

    const transfer = channels > 1 ? [left.buffer, right.buffer] : [left.buffer];
    worker.postMessage(
      { left: left.buffer, right: channels > 1 ? right.buffer : null, channels, sampleRate },
      transfer
    );
  });
}

async function encodeBufferToTaggedMp3(arrayBuffer, track, onProgress) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  const audioBuf = await ctx.decodeAudioData(arrayBuffer.slice(0));
  await ctx.close().catch(() => {});

  const channels = Math.min(2, audioBuf.numberOfChannels);
  const sampleRate = audioBuf.sampleRate;
  const left = floatToInt16(audioBuf.getChannelData(0));
  const right = channels > 1 ? floatToInt16(audioBuf.getChannelData(1)) : left;

  const mp3Buffer = await encodeMp3InWorker(left, right, channels, sampleRate, onProgress);
  let rawBlob = new Blob([mp3Buffer], { type: 'audio/mpeg' });

  try {
    await loadExternalScript('/vendor/lame/browser-id3-writer.min.js', 4000);
    if (window.ID3Writer) {
      const writer = new window.ID3Writer(mp3Buffer);
      if (track.title) writer.setFrame('TIT2', track.title);
      if (track.artist) writer.setFrame('TPE1', [track.artist]);
      if (track.album) writer.setFrame('TALB', track.album);
      writer.addTag();
      rawBlob = writer.getBlob();
    }
  } catch {
    // Keep untagged MP3 if ID3 tagger fails
  }
  return rawBlob;
}

async function downloadTrack(track) {
  if (!track) return;
  const label = `${track.artist ? `${track.artist} - ` : ''}${track.title}`;
  setDownloadPill(`Downloading "${label}"...`);

  const params = new URLSearchParams();
  if (track.videoId) params.set('videoId', track.videoId);
  params.set('q', `${track.artist || ''} ${track.title || ''}`.trim());
  if (track.title) params.set('title', track.title);
  if (track.artist) params.set('artist', track.artist);
  if (track.album) params.set('album', track.album);
  if (track.artwork) params.set('artwork', track.artwork);

  const baseUrl = getDownloadBaseUrl();
  try {
    const { buffer, audioFormat } = await fetchDownloadBuffer(
      baseUrl,
      params,
      (pct) => setDownloadPill(`Downloading "${label}"... ${pct}%`),
      (statusText) => setDownloadPill(`${label}: ${statusText}`)
    );

    let blob;
    let ext = 'mp3';
    if (audioFormat === 'mp3') {
      blob = new Blob([buffer], { type: 'audio/mpeg' });
    } else {
      try {
        setDownloadPill(`Converting "${label}" to MP3... 0%`);
        blob = await encodeBufferToTaggedMp3(buffer, track, (pct) => {
          setDownloadPill(`Converting "${label}" to MP3... ${pct}%`);
        });
      } catch {
        // Never lose the download if Web Audio / Worker fails on an edge codec
        blob = new Blob([buffer], { type: 'audio/mp4' });
        ext = 'm4a';
      }
    }

    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `${label.replace(/[<>:"/\\|?*]/g, '')}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    setDownloadPill(`Saved "${label}.${ext}"`, 4000);
  } catch (err) {
    setDownloadPill(`Download failed: ${err.message}`, 5000);
    showToast(err.message);
  }
}

async function downloadTrackList(tracks, name = 'album') {
  if (!tracks?.length) return;
  showToast(`Starting ${tracks.length} MP3 downloads (${name})...`);
  for (const t of tracks) {
    await downloadTrack(t);
  }
}

const state = {
  view: 'discover',
  daily: null,
  activeGenre: 'topGlobal',
  searchMode: 'smart',
  searchResults: [],
  searchAlbums: [],
  searchArtists: [],
  collectionData: null,
  syncedLines: [],
  queue: [],
  queueIndex: -1,
  shuffle: false,
  repeat: 'off', // off | all | one
  liked: [],
  playlists: [],
  recent: [],
  activeLibTab: 'liked',
  drawerTab: 'queue',
  pendingPlaylistTrack: null,
  seeking: false
};

const audio = document.getElementById('audio-element');
const visualizer = new MiniVisualizer(document.getElementById('mini-visualizer'), audio);

/* ---------- Serverless YouTube Embed Audio Engine (used when yt-dlp isn't on host, e.g. Vercel) ---------- */
let activeEngine = 'audio'; // 'audio' | 'yt'
let ytPlayer = null;
let ytReadyPromise = null;
let ytTicker = null;

function ensureYtPlayer() {
  if (ytReadyPromise) return ytReadyPromise;
  ytReadyPromise = new Promise((resolve) => {
    const hostDiv = document.createElement('div');
    hostDiv.id = 'yt-audio-host';
    hostDiv.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:200px;height:200px;opacity:0;pointer-events:none;';
    document.body.appendChild(hostDiv);

    const mountPlayer = () => {
      ytPlayer = new window.YT.Player('yt-audio-host', {
        height: '200',
        width: '200',
        playerVars: { autoplay: 1, controls: 0, playsinline: 1, rel: 0 },
        events: {
          onReady: () => resolve(ytPlayer),
          onStateChange: (ev) => {
            if (activeEngine !== 'yt') return;
            const playBtn = document.getElementById('btn-play-pause');
            if (ev.data === window.YT.PlayerState.PLAYING) {
              playBtn.textContent = '⏸';
              visualizer.start();
              startYtProgressTick();
            } else if (ev.data === window.YT.PlayerState.PAUSED) {
              playBtn.textContent = '▶';
              visualizer.stop();
              stopYtProgressTick();
            } else if (ev.data === window.YT.PlayerState.ENDED) {
              stopYtProgressTick();
              playNext(false);
            }
          }
        }
      });
    };

    if (window.YT && window.YT.Player) {
      mountPlayer();
      return;
    }
    const prevReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevReady === 'function') prevReady();
      mountPlayer();
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
  });
  return ytReadyPromise;
}

function stopYtProgressTick() {
  if (ytTicker) {
    clearInterval(ytTicker);
    ytTicker = null;
  }
}

function startYtProgressTick() {
  stopYtProgressTick();
  ytTicker = setInterval(() => {
    if (activeEngine !== 'yt' || !ytPlayer || state.seeking) return;
    const dur = ytPlayer.getDuration?.() || 0;
    const cur = ytPlayer.getCurrentTime?.() || 0;
    document.getElementById('time-current').textContent = formatTime(cur);
    document.getElementById('time-total').textContent = formatTime(dur);
    document.getElementById('seek-slider').value = dur > 0 ? String((cur / dur) * 100) : '0';
    updateActiveLyricLine(cur);
  }, 500);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatDurationMs(ms) {
  if (!ms) return '';
  return formatTime(ms / 1000);
}

function showToast(msg) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* ---------- Library Persistence ---------- */
function loadLocalLibrary() {
  try {
    const raw = JSON.parse(localStorage.getItem(LIB_STORAGE_KEY) || '{}');
    state.liked = Array.isArray(raw.liked) ? raw.liked : [];
    state.playlists = Array.isArray(raw.playlists) ? raw.playlists : [];
    state.recent = Array.isArray(raw.recent) ? raw.recent : [];
  } catch {
    state.liked = [];
    state.playlists = [];
    state.recent = [];
  }
}

async function syncLibraryFromServer() {
  try {
    const res = await fetch('/api/library');
    if (!res.ok) return;
    const data = await res.json();
    if (!state.liked.length && data.liked?.length) state.liked = data.liked;
    if (!state.playlists.length && data.playlists?.length) state.playlists = data.playlists;
    if (!state.recent.length && data.recent?.length) state.recent = data.recent;
    saveLibrary(false);
    renderSidebarPlaylists();
    renderRecent();
    updateLikedCount();
  } catch {
    // ignore
  }
}

function saveLibrary(pushServer = true) {
  const payload = {
    liked: state.liked.slice(0, 500),
    playlists: state.playlists.slice(0, 100),
    recent: state.recent.slice(0, 40)
  };
  try {
    localStorage.setItem(LIB_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
  if (pushServer) {
    fetch('/api/library', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).catch(() => {});
  }
  updateLikedCount();
  renderSidebarPlaylists();
}

function isLiked(trackId) {
  return state.liked.some((t) => t.id === trackId);
}

function toggleLike(track) {
  if (!track) return;
  const idx = state.liked.findIndex((t) => t.id === track.id);
  if (idx >= 0) {
    state.liked.splice(idx, 1);
    showToast(`Removed "${track.title}" from Liked Songs`);
  } else {
    state.liked.unshift(track);
    showToast(`Liked "${track.title}"`);
  }
  saveLibrary();
  updatePlayerLikeButton();
  if (state.view === 'library') renderLibraryView();
}

function updateLikedCount() {
  const el = document.getElementById('liked-count');
  if (el) el.textContent = String(state.liked.length);
}

/* ---------- Navigation ---------- */
const viewHistory = ['discover'];

function switchView(viewName, pushHist = true) {
  if (pushHist && state.view !== viewName) {
    viewHistory.push(viewName);
    if (viewHistory.length > 20) viewHistory.shift();
  }
  state.view = viewName;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
  document.querySelectorAll('.nav-pill-btn').forEach((n) => n.classList.toggle('active', n.dataset.view === viewName));
  if (viewName === 'library') renderLibraryView();
}

function updateGreeting() {
  const el = document.getElementById('home-greeting');
  if (!el) return;
  const hr = new Date().getHours();
  el.textContent = hr < 12 ? 'good morning' : hr < 18 ? 'good afternoon' : 'good evening';
}

/* ---------- Audio Player ---------- */
function currentTrack() {
  if (state.queueIndex < 0 || state.queueIndex >= state.queue.length) return null;
  return state.queue[state.queueIndex];
}

function buildStreamUrl(track) {
  const params = new URLSearchParams();
  if (track.videoId) params.set('videoId', track.videoId);
  params.set('q', `${track.artist} ${track.title}`.trim());
  return `/api/stream?${params.toString()}`;
}

async function playTrackFromList(list, index) {
  if (!Array.isArray(list) || !list[index]) return;
  state.queue = [...list];
  state.queueIndex = index;
  await playCurrent();
}

async function playCurrent() {
  const track = currentTrack();
  if (!track) return;

  const titleEl = document.getElementById('player-title');
  const artistEl = document.getElementById('player-artist');
  const artWrapEl = document.getElementById('player-art-wrap');
  const artEl = document.getElementById('player-art');
  const likeBtn = document.getElementById('btn-like-current');
  const dlBtn = document.getElementById('btn-download-current');
  const playBtn = document.getElementById('btn-play-pause');

  titleEl.classList.remove('idle');
  titleEl.textContent = track.title;
  artistEl.textContent = `Loading audio • ${track.artist}`;
  playBtn.textContent = '⏳';
  if (likeBtn) likeBtn.style.display = 'grid';
  if (dlBtn) dlBtn.style.display = 'grid';

  if (track.artwork) {
    artEl.src = track.artwork;
    artWrapEl.style.display = 'block';
  } else {
    artWrapEl.style.display = 'none';
  }

  updatePlayerLikeButton();
  highlightPlayingCards();

  // Record in recently played
  state.recent = [track, ...state.recent.filter((t) => t.id !== track.id)].slice(0, 30);
  saveLibrary();
  renderRecent();

  try {
    const params = new URLSearchParams();
    if (track.videoId) params.set('videoId', track.videoId);
    params.set('q', `${track.artist} ${track.title}`.trim());
    const res = await fetch(`/api/resolve?${params.toString()}`);
    const resolved = await res.json();
    if (!res.ok) throw new Error(resolved.error || 'Track lookup failed');

    if (resolved.mode === 'yt-embed' || resolved.mode === 'yt-search') {
      activeEngine = 'yt';
      audio.pause();
      audio.removeAttribute('src');
      const player = await ensureYtPlayer();
      player.setVolume(Math.round(audio.volume * 100));
      if (audio.muted) player.mute();
      else player.unMute();
      if (resolved.mode === 'yt-search') {
        player.loadPlaylist({ listType: 'search', list: resolved.query });
      } else {
        player.loadVideoById(resolved.videoId);
      }
      artistEl.textContent = track.artist;
      playBtn.textContent = '⏸';
      visualizer.start();
    } else {
      activeEngine = 'audio';
      stopYtProgressTick();
      if (ytPlayer?.stopVideo) ytPlayer.stopVideo();
      audio.src = buildStreamUrl({ ...track, videoId: resolved.videoId });
      await audio.play();
      artistEl.textContent = track.artist;
      playBtn.textContent = '⏸';
      visualizer.start();
    }

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || 'PulseWave',
        artwork: track.artwork ? [{ src: track.artwork, sizes: '600x600', type: 'image/jpeg' }] : []
      });
    }
  } catch {
    playBtn.textContent = '▶';
    artistEl.textContent = `${track.artist} (Click play to retry)`;
    showToast(`Could not start "${track.title}"`);
  }

  if (document.getElementById('side-drawer').classList.contains('open')) {
    renderDrawerBody();
  }
}

function updatePlayerLikeButton() {
  const btn = document.getElementById('btn-like-current');
  const track = currentTrack();
  const liked = track ? isLiked(track.id) : false;
  btn.textContent = liked ? '♥' : '♡';
  btn.style.color = liked ? '#ff4d8d' : '';
}

function highlightPlayingCards() {
  const activeId = currentTrack()?.id;
  document.querySelectorAll('[data-track-id]').forEach((el) => {
    el.classList.toggle('playing', activeId && el.dataset.trackId === activeId);
  });
}

function playNext(manual = false) {
  if (!state.queue.length) return;
  if (!manual && state.repeat === 'one') {
    if (activeEngine === 'yt' && ytPlayer?.seekTo) {
      ytPlayer.seekTo(0, true);
      ytPlayer.playVideo();
    } else {
      audio.currentTime = 0;
      audio.play().catch(() => {});
    }
    return;
  }
  if (state.shuffle && state.queue.length > 1) {
    let nextIdx = state.queueIndex;
    while (nextIdx === state.queueIndex) {
      nextIdx = Math.floor(Math.random() * state.queue.length);
    }
    state.queueIndex = nextIdx;
    playCurrent();
    return;
  }
  if (state.queueIndex + 1 < state.queue.length) {
    state.queueIndex++;
    playCurrent();
  } else if (state.repeat === 'all') {
    state.queueIndex = 0;
    playCurrent();
  } else {
    document.getElementById('btn-play-pause').textContent = '▶';
    visualizer.stop();
  }
}

function playPrev() {
  if (!state.queue.length) return;
  const cur = activeEngine === 'yt' ? (ytPlayer?.getCurrentTime?.() || 0) : audio.currentTime;
  if (cur > 4) {
    if (activeEngine === 'yt' && ytPlayer?.seekTo) ytPlayer.seekTo(0, true);
    else audio.currentTime = 0;
    return;
  }
  if (state.queueIndex > 0) {
    state.queueIndex--;
    playCurrent();
  } else if (state.repeat === 'all') {
    state.queueIndex = state.queue.length - 1;
    playCurrent();
  }
}

function addToQueue(track) {
  if (!track) return;
  state.queue.push(track);
  showToast(`Added "${track.title}" to queue`);
  if (state.queueIndex === -1) {
    state.queueIndex = 0;
    playCurrent();
  } else if (document.getElementById('side-drawer').classList.contains('open')) {
    renderDrawerBody();
  }
}

/* ---------- Daily Charts & Discover ---------- */
async function loadDailyCharts(force = false) {
  const metaEl = document.getElementById('daily-status-meta');
  const syncBtn = document.getElementById('btn-sync-daily');
  try {
    if (force && metaEl) metaEl.textContent = 'syncing...';
    const res = await fetch(force ? '/api/daily/refresh' : '/api/daily', {
      method: force ? 'POST' : 'GET'
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Daily sync failed');
    state.daily = data;

    const dateEl = document.getElementById('hero-date-label');
    if (dateEl) dateEl.textContent = data.dateLabel || '';
    if (metaEl) metaEl.textContent = force ? 'synced!' : 'daily sync';

    renderNewReleases(data.newReleases || []);
    renderDiscoverGrid();
    if (force) showToast("Today's global music charts updated!");
  } catch (err) {
    if (metaEl) metaEl.textContent = 'sync retry';
  } finally {
    if (syncBtn) syncBtn.disabled = false;
  }
}

function renderNewReleases(albums) {
  const strip = document.getElementById('new-releases-strip');
  if (!strip) return;
  if (!albums.length) {
    strip.innerHTML = '<div class="muted">Loading new releases...</div>';
    return;
  }
  strip.innerHTML = albums
    .map(
      (al) => `
    <div class="release-card" data-release-id="${escapeHtml(al.id)}">
      <div class="release-art-wrap">
        <img src="${escapeHtml(al.artwork)}" alt="${escapeHtml(al.title)}" loading="lazy" />
        <button class="release-play-fab" title="Open &amp; Play Album">▶</button>
      </div>
      <div class="release-title" title="${escapeHtml(al.title)}">${escapeHtml(al.title)}</div>
      <div class="release-sub" title="${escapeHtml(al.artist)}">${escapeHtml(al.artist)}${al.year ? ` · ${escapeHtml(al.year)}` : ''}</div>
    </div>`
    )
    .join('');
}

function getDiscoverTracks() {
  if (!state.daily) return [];
  if (state.activeGenre === 'topGlobal') return state.daily.topGlobal || [];
  if (state.activeGenre === 'dailyMix') return state.daily.dailyMix || [];
  return state.daily.genres?.[state.activeGenre]?.tracks || [];
}

function renderHitsInto(container, tracks, listKey) {
  const activeId = currentTrack()?.id;
  container.innerHTML = tracks
    .map(
      (t, idx) => `
    <div class="hit-item ${activeId === t.id ? 'playing' : ''}" data-track-id="${escapeHtml(t.id)}" data-idx="${idx}" data-list="${listKey}">
      <img src="${escapeHtml(t.artwork)}" alt="${escapeHtml(t.title)}" loading="lazy" />
      <div class="hit-meta">
        <div class="hit-title-row">
          <span class="hit-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</span>
          ${t.explicit ? '<span class="explicit-badge">E</span>' : ''}
        </div>
        <div class="hit-artist" title="${escapeHtml(t.artist)}">${escapeHtml(t.artist)}</div>
      </div>
      <div class="hit-right">
        <div class="hit-hover-actions">
          <button class="mini-action-btn" data-action="download" title="Download MP3">⬇</button>
          <button class="mini-action-btn" data-action="queue" title="Add to queue">+</button>
          <button class="mini-action-btn" data-action="like" title="Like">${isLiked(t.id) ? '♥' : '♡'}</button>
        </div>
        <span class="hit-duration">${formatDurationMs(t.durationMs)}</span>
      </div>
    </div>`
    )
    .join('');
}

function renderDiscoverGrid() {
  const grid = document.getElementById('discover-grid');
  const tracks = getDiscoverTracks();
  if (!tracks.length) {
    grid.innerHTML = '<div class="muted">Loading top hits...</div>';
    return;
  }
  renderHitsInto(grid, tracks, 'discover');
}

function renderRecent() {
  const header = document.getElementById('recent-header');
  const listEl = document.getElementById('recent-list');
  if (!state.recent.length) {
    header.style.display = 'none';
    listEl.innerHTML = '';
    return;
  }
  header.style.display = 'flex';
  renderHitsInto(listEl, state.recent.slice(0, 10), 'recent');
}

function renderTrackRows(container, tracks, listKey) {
  const activeId = currentTrack()?.id;
  container.innerHTML = tracks
    .map(
      (t, idx) => `
    <div class="track-row ${activeId === t.id ? 'playing' : ''}" data-track-id="${escapeHtml(t.id)}" data-idx="${idx}" data-list="${listKey}">
      <img src="${escapeHtml(t.artwork)}" alt="" loading="lazy" />
      <div class="track-row-info">
        <div class="track-row-title">${escapeHtml(t.title)}</div>
        <div class="track-row-sub">${escapeHtml(t.artist)} • ${escapeHtml(t.album || 'Single')}</div>
      </div>
      <div class="track-row-actions">
        <button class="mini-action-btn" data-action="download" title="Download MP3">⬇ MP3</button>
        <button class="mini-action-btn" data-action="queue" title="Add to queue">+ Queue</button>
        <button class="mini-action-btn" data-action="playlist" title="Add to playlist">+ Playlist</button>
        <button class="mini-action-btn" data-action="like" title="Like">${isLiked(t.id) ? '♥' : '♡'}</button>
      </div>
      <div class="track-dur">${formatDurationMs(t.durationMs)}</div>
    </div>`
    )
    .join('');
}

/* ---------- Full-Page Album / Artist View ---------- */
function renderCollectionView() {
  const heroEl = document.getElementById('collection-hero');
  const tracksEl = document.getElementById('collection-page-tracks');
  const c = state.collectionData;
  if (!c || c.loading) {
    heroEl.innerHTML = '<div class="muted">Loading album / artist...</div>';
    tracksEl.innerHTML = '';
    return;
  }
  if (c.error) {
    heroEl.innerHTML = `<div class="muted">${escapeHtml(c.error)}</div>`;
    tracksEl.innerHTML = '';
    return;
  }

  heroEl.innerHTML = `
    ${c.artwork ? `<img src="${escapeHtml(c.artwork)}" alt="${escapeHtml(c.title)}" />` : ''}
    <div class="collection-meta">
      <h1>${escapeHtml(c.title)}</h1>
      <div class="muted">${escapeHtml(c.subtitle)} • ${c.tracks.length} tracks</div>
      <div class="collection-actions">
        <button class="btn-primary sm" id="btn-col-play-all">▶ play all</button>
        <button class="btn-secondary sm" id="btn-col-dl-all">⬇ download all mp3s</button>
      </div>
    </div>
  `;
  renderTrackRows(tracksEl, c.tracks || [], 'collection');
}

async function openCollection(type, id) {
  state.collectionData = { loading: true };
  switchView('collection');
  renderCollectionView();
  try {
    const res = await fetch(`/api/music/${type}?id=${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to load');
    state.collectionData = {
      title: data.album?.title || data.artist?.name || 'Collection',
      subtitle: data.album ? `${data.album.artist}${data.album.year ? ` • ${data.album.year}` : ''}` : data.artist?.genre || '',
      artwork: data.album?.artwork || data.artist?.artwork || '',
      tracks: data.tracks || []
    };
  } catch (err) {
    state.collectionData = { error: err.message };
  }
  renderCollectionView();
}

async function performSearch(query, autoPlayFirst = false) {
  const q = (query || '').trim();
  if (!q) return;
  switchView('search');
  document.getElementById('global-search-input').value = q;
  const statusEl = document.getElementById('search-status');
  const resultsEl = document.getElementById('search-results');
  const artistsSec = document.getElementById('search-artists-section');
  const artistsList = document.getElementById('search-artists-list');
  const albumsSec = document.getElementById('search-albums-section');
  const albumsList = document.getElementById('search-albums-list');
  const tracksHeader = document.getElementById('search-tracks-header');

  statusEl.textContent = `Searching "${q}" across global catalogs...`;
  resultsEl.innerHTML = '';
  artistsSec.style.display = 'none';
  albumsSec.style.display = 'none';
  tracksHeader.style.display = 'none';

  try {
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&mode=${encodeURIComponent(state.searchMode)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Search failed');

    state.searchResults = data.results || [];
    state.searchAlbums = data.albums || [];
    state.searchArtists = data.artists || [];

    if (state.searchArtists.length) {
      artistsSec.style.display = 'block';
      artistsList.innerHTML = state.searchArtists
        .map(
          (a) =>
            `<button type="button" class="artist-chip" data-artist-id="${escapeHtml(a.id)}">🎤 ${escapeHtml(a.name)}</button>`
        )
        .join('');
    }

    if (state.searchAlbums.length) {
      albumsSec.style.display = 'block';
      albumsList.innerHTML = state.searchAlbums
        .map(
          (al) => `
        <div class="release-card" data-album-id="${escapeHtml(al.id)}">
          <div class="release-art-wrap">
            <img src="${escapeHtml(al.artwork)}" alt="${escapeHtml(al.title)}" loading="lazy" />
            <button class="release-play-fab" title="Open Album">▶</button>
          </div>
          <div class="release-title" title="${escapeHtml(al.title)}">${escapeHtml(al.title)}</div>
          <div class="release-sub" title="${escapeHtml(al.artist)}">${escapeHtml(al.artist)}${al.year ? ` · ${al.year}` : ''}</div>
        </div>`
        )
        .join('');
    }

    if (!state.searchResults.length) {
      statusEl.textContent = `No tracks found for "${q}". Try switching to Deep Audio mode!`;
      return;
    }

    tracksHeader.style.display = 'flex';
    statusEl.textContent = `Found ${state.searchResults.length} tracks for "${q}" — click any song, album, or artist`;
    renderTrackRows(resultsEl, state.searchResults, 'search');

    if (autoPlayFirst && state.searchResults.length) {
      playTrackFromList(state.searchResults, 0);
    }
  } catch (err) {
    statusEl.textContent = `Search error: ${err.message}`;
  }
}

/* ---------- Library & Playlists ---------- */
function renderSidebarPlaylists() {
  // Sidebar removed in clean top-nav layout; playlists shown under Library
}

function createPlaylist(name, initialTrack = null) {
  const clean = (name || '').trim();
  if (!clean) return;
  const pl = {
    id: `pl-${Date.now()}`,
    name: clean,
    tracks: initialTrack ? [initialTrack] : []
  };
  state.playlists.unshift(pl);
  saveLibrary();
  showToast(`Created playlist "${clean}"`);
  if (state.view === 'library') renderLibraryView();
}

function promptNewPlaylist(initialTrack = null) {
  const name = window.prompt('Enter playlist name:');
  if (name && name.trim()) {
    createPlaylist(name, initialTrack);
  }
}

function openAddToPlaylistModal(track) {
  state.pendingPlaylistTrack = track;
  const modal = document.getElementById('playlist-modal');
  const list = document.getElementById('playlist-modal-list');
  if (!state.playlists.length) {
    list.innerHTML = '<div class="muted" style="font-size:0.86rem;">No playlists yet. Create one below!</div>';
  } else {
    list.innerHTML = state.playlists
      .map(
        (pl, idx) =>
          `<button class="btn-secondary" style="text-align:left;" data-pick-pl="${idx}">📁 ${escapeHtml(pl.name)} (${pl.tracks.length} tracks)</button>`
      )
      .join('');
  }
  modal.classList.add('open');
}

function renderLibraryView() {
  const container = document.getElementById('library-content');
  document.querySelectorAll('.lib-tab').forEach((t) => t.classList.toggle('active', t.dataset.libtab === state.activeLibTab));

  if (state.activeLibTab === 'liked') {
    if (!state.liked.length) {
      container.innerHTML = '<div class="muted">No liked songs yet. Tap ♡ on any track!</div>';
      return;
    }
    container.innerHTML = '<div class="track-list" id="lib-liked-list"></div>';
    renderTrackRows(document.getElementById('lib-liked-list'), state.liked, 'liked');
  } else if (state.activeLibTab === 'history') {
    if (!state.recent.length) {
      container.innerHTML = '<div class="muted">No play history yet.</div>';
      return;
    }
    container.innerHTML = '<div class="track-list" id="lib-history-list"></div>';
    renderTrackRows(document.getElementById('lib-history-list'), state.recent, 'recent');
  } else {
    if (!state.playlists.length) {
      container.innerHTML = '<div class="muted">Create a playlist using "+ New Playlist" above!</div>';
      return;
    }
    container.innerHTML = `<div class="playlist-grid">${state.playlists
      .map(
        (pl, idx) => `
      <div class="playlist-card">
        <h3>${escapeHtml(pl.name)}</h3>
        <div class="muted" style="font-size:0.82rem;">${pl.tracks.length} tracks</div>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;">
          <button class="btn-primary sm" data-play-pl="${idx}">▶ Play</button>
          <button class="btn-secondary sm" data-dl-pl="${idx}">⬇ MP3s</button>
          <button class="btn-secondary sm" data-del-pl="${idx}">Delete</button>
        </div>
      </div>`
      )
      .join('')}</div>`;
  }
}

/* ---------- Queue & LRCLIB Synced Lyrics & Collection Drawer ---------- */
function parseSyncedLrc(lrc) {
  if (!lrc) return [];
  const lines = [];
  for (const row of lrc.split(/\r?\n/)) {
    const m = /^\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\]\s*(.*)$/.exec(row.trim());
    if (!m) continue;
    const min = Number(m[1]);
    const sec = Number(m[2]);
    const ms = m[3] ? Number(m[3].padEnd(3, '0')) / 1000 : 0;
    const text = m[4].trim();
    if (text) lines.push({ time: min * 60 + sec + ms, text });
  }
  return lines;
}

function updateActiveLyricLine(currentSec) {
  if (state.drawerTab !== 'lyrics' || !state.syncedLines.length) return;
  const container = document.getElementById('synced-lyrics-list');
  if (!container) return;
  let activeIdx = -1;
  for (let i = 0; i < state.syncedLines.length; i++) {
    if (state.syncedLines[i].time <= currentSec + 0.25) activeIdx = i;
    else break;
  }
  const els = container.querySelectorAll('.lyric-line');
  els.forEach((el, idx) => {
    const isAct = idx === activeIdx;
    if (isAct && !el.classList.contains('active')) {
      el.classList.add('active');
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else if (!isAct) {
      el.classList.remove('active');
    }
  });
}

async function renderDrawerBody() {
  const body = document.getElementById('drawer-body');
  document.querySelectorAll('.drawer-tab').forEach((t) => t.classList.toggle('active', t.dataset.dtab === state.drawerTab));

  if (state.drawerTab === 'collection') {
    const c = state.collectionData;
    if (!c || c.loading) {
      body.innerHTML = '<div class="muted">Loading album / artist tracks...</div>';
      return;
    }
    if (c.error) {
      body.innerHTML = `<div class="muted">${escapeHtml(c.error)}</div>`;
      return;
    }
    body.innerHTML = `
      <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px;">
        ${c.artwork ? `<img src="${escapeHtml(c.artwork)}" alt="" style="width:64px;height:64px;border-radius:10px;object-fit:cover;" />` : ''}
        <div style="min-width:0;">
          <h3 style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(c.title)}</h3>
          <div class="muted" style="font-size:0.82rem;">${escapeHtml(c.subtitle)}</div>
          <button class="btn-primary sm" id="btn-play-collection" style="margin-top:6px;">▶ Play All</button>
        </div>
      </div>
      <div class="track-row-list" id="collection-track-list"></div>
    `;
    renderTrackRows(document.getElementById('collection-track-list'), c.tracks || [], 'collection');
    return;
  }

  if (state.drawerTab === 'queue') {
    if (!state.queue.length) {
      body.innerHTML = '<div class="muted">Queue is empty. Play a song to populate Up Next!</div>';
      return;
    }
    body.innerHTML = `<div class="track-row-list">${state.queue
      .map(
        (t, idx) => `
      <div class="track-row ${idx === state.queueIndex ? 'playing' : ''}" data-q-idx="${idx}">
        <img src="${escapeHtml(t.artwork)}" alt="" />
        <div class="track-row-info">
          <div class="track-row-title">${escapeHtml(t.title)}</div>
          <div class="track-row-sub">${escapeHtml(t.artist)}</div>
        </div>
        <button class="mini-action-btn" data-remove-q="${idx}">✕</button>
        <div></div>
      </div>`
      )
      .join('')}</div>`;
    return;
  }

  const track = currentTrack();
  state.syncedLines = [];
  if (!track) {
    body.innerHTML = '<div class="muted">Play a song to view LRCLIB synced lyrics!</div>';
    return;
  }
  body.innerHTML = `<div class="muted">Loading LRCLIB lyrics for ${escapeHtml(track.title)}...</div>`;
  try {
    const res = await fetch(
      `/api/lyrics?artist=${encodeURIComponent(track.artist)}&title=${encodeURIComponent(track.title)}`
    );
    const data = await res.json();
    const synced = parseSyncedLrc(data.syncedLyrics);
    if (synced.length) {
      state.syncedLines = synced;
      body.innerHTML = `<h3 style="margin-bottom:10px;">${escapeHtml(track.title)} <span class="live-tag" style="margin-left:6px;">LRCLIB SYNCED</span></h3><div id="synced-lyrics-list">${synced
        .map((l, idx) => `<div class="lyric-line" data-l-idx="${idx}">${escapeHtml(l.text)}</div>`)
        .join('')}</div>`;
      return;
    }
    const raw = data.plainLyrics || '';
    if (!raw.trim()) {
      body.innerHTML = '<div class="muted">No lyrics found on LRCLIB for this track.</div>';
    } else {
      body.innerHTML = `<h3 style="margin-bottom:10px;">${escapeHtml(track.title)}</h3><div class="lyrics-text">${escapeHtml(raw)}</div>`;
    }
  } catch {
    body.innerHTML = '<div class="muted">Could not load lyrics right now.</div>';
  }
}

function openDrawer(tab) {
  state.drawerTab = tab;
  document.getElementById('side-drawer').classList.add('open');
  renderDrawerBody();
}

/* ---------- Event Wiring ---------- */
function getListByKey(key) {
  if (key === 'search') return state.searchResults;
  if (key === 'liked') return state.liked;
  if (key === 'recent') return state.recent;
  if (key === 'collection') return state.collectionData?.tracks || [];
  return getDiscoverTracks();
}

function handleTrackInteraction(e, listOverride = null) {
  const cardOrRow = e.target.closest('[data-track-id]');
  if (!cardOrRow) return;
  const idx = Number(cardOrRow.dataset.idx);
  const listKey = cardOrRow.dataset.list;
  const list = listOverride || getListByKey(listKey);
  const track = list[idx];
  if (!track) return;

  const actionBtn = e.target.closest('[data-action]');
  const action = actionBtn?.dataset.action;

  if (action === 'download') {
    e.stopPropagation();
    downloadTrack(track);
  } else if (action === 'queue') {
    e.stopPropagation();
    addToQueue(track);
  } else if (action === 'playlist') {
    e.stopPropagation();
    openAddToPlaylistModal(track);
  } else if (action === 'like') {
    e.stopPropagation();
    toggleLike(track);
    if (actionBtn) actionBtn.textContent = isLiked(track.id) ? '♥' : '♡';
  } else {
    playTrackFromList(list, idx);
  }
}

function setupEvents() {
  // Navigation
  document.querySelectorAll('.nav-pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.getElementById('btn-nav-back')?.addEventListener('click', () => {
    if (viewHistory.length > 1) {
      viewHistory.pop();
      switchView(viewHistory[viewHistory.length - 1], false);
    } else {
      switchView('discover', false);
    }
  });

  // Global search
  document.getElementById('global-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    performSearch(document.getElementById('global-search-input').value);
  });

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.searchMode = btn.dataset.mode;
      document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const q = document.getElementById('global-search-input').value.trim();
      if (q) performSearch(q);
    });
  });

  // Discover interactions
  document.getElementById('new-releases-strip')?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-release-id]');
    if (!card?.dataset.releaseId) return;
    if (e.target.closest('.release-play-fab')) {
      fetch(`/api/music/album?id=${encodeURIComponent(card.dataset.releaseId)}`)
        .then((r) => r.json())
        .then((d) => {
          if (d.tracks?.length) playTrackFromList(d.tracks, 0);
        })
        .catch(() => {});
    } else {
      openCollection('album', card.dataset.releaseId);
    }
  });

  document.getElementById('genre-tabs').addEventListener('click', (e) => {
    const pill = e.target.closest('[data-genre]');
    if (!pill) return;
    state.activeGenre = pill.dataset.genre;
    document.querySelectorAll('#genre-tabs .genre-pill').forEach((p) => p.classList.toggle('active', p === pill));
    renderDiscoverGrid();
  });

  document.getElementById('discover-grid').addEventListener('click', (e) => handleTrackInteraction(e, getDiscoverTracks()));
  document.getElementById('recent-list').addEventListener('click', (e) => handleTrackInteraction(e));
  document.getElementById('search-results').addEventListener('click', (e) => handleTrackInteraction(e));
  document.getElementById('search-albums-list').addEventListener('click', (e) => {
    const card = e.target.closest('[data-album-id]');
    if (card?.dataset.albumId) openCollection('album', card.dataset.albumId);
  });
  document.getElementById('search-artists-list').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-artist-id]');
    if (chip?.dataset.artistId) openCollection('artist', chip.dataset.artistId);
  });

  document.getElementById('btn-play-all-hits')?.addEventListener('click', () => {
    const tracks = getDiscoverTracks();
    if (tracks.length) playTrackFromList(tracks, 0);
  });

  document.getElementById('btn-sync-daily')?.addEventListener('click', () => loadDailyCharts(true));
  document.getElementById('btn-clear-recent').addEventListener('click', () => {
    state.recent = [];
    saveLibrary();
    renderRecent();
  });

  // Player controls
  const playPauseBtn = document.getElementById('btn-play-pause');
  playPauseBtn.addEventListener('click', () => {
    if (activeEngine === 'yt' && ytPlayer) {
      const st = ytPlayer.getPlayerState?.();
      if (st === window.YT?.PlayerState?.PLAYING) ytPlayer.pauseVideo();
      else ytPlayer.playVideo();
      return;
    }
    if (!audio.src) {
      const top = state.daily?.topGlobal || [];
      if (top.length) playTrackFromList(top, 0);
      return;
    }
    if (audio.paused) {
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  });

  audio.addEventListener('play', () => {
    playPauseBtn.textContent = '⏸';
    visualizer.start();
  });
  audio.addEventListener('pause', () => {
    playPauseBtn.textContent = '▶';
    visualizer.stop();
  });
  audio.addEventListener('ended', () => playNext(false));

  const seekSlider = document.getElementById('seek-slider');
  const timeCur = document.getElementById('time-current');
  const timeTot = document.getElementById('time-total');

  audio.addEventListener('timeupdate', () => {
    if (state.seeking) return;
    const dur = audio.duration || 0;
    const cur = audio.currentTime || 0;
    timeCur.textContent = formatTime(cur);
    timeTot.textContent = formatTime(dur);
    seekSlider.value = dur > 0 ? String((cur / dur) * 100) : '0';
    updateActiveLyricLine(cur);
  });

  seekSlider.addEventListener('input', () => {
    state.seeking = true;
    const dur = activeEngine === 'yt' ? (ytPlayer?.getDuration?.() || 0) : (audio.duration || 0);
    timeCur.textContent = formatTime((Number(seekSlider.value) / 100) * dur);
  });
  seekSlider.addEventListener('change', () => {
    if (activeEngine === 'yt' && ytPlayer?.getDuration) {
      const dur = ytPlayer.getDuration() || 0;
      if (dur > 0) ytPlayer.seekTo((Number(seekSlider.value) / 100) * dur, true);
    } else {
      const dur = audio.duration || 0;
      if (dur > 0) audio.currentTime = (Number(seekSlider.value) / 100) * dur;
    }
    state.seeking = false;
  });

  document.getElementById('btn-next').addEventListener('click', () => playNext(true));
  document.getElementById('btn-prev').addEventListener('click', playPrev);

  const shuffleBtn = document.getElementById('btn-shuffle');
  shuffleBtn.addEventListener('click', () => {
    state.shuffle = !state.shuffle;
    shuffleBtn.classList.toggle('active', state.shuffle);
    showToast(state.shuffle ? 'Shuffle On' : 'Shuffle Off');
  });

  const repeatBtn = document.getElementById('btn-repeat');
  repeatBtn.addEventListener('click', () => {
    const order = ['off', 'all', 'one'];
    state.repeat = order[(order.indexOf(state.repeat) + 1) % order.length];
    repeatBtn.classList.toggle('active', state.repeat !== 'off');
    repeatBtn.innerHTML = `<i data-lucide="${state.repeat === 'one' ? 'repeat-1' : 'repeat'}" class="lu-icon"></i>`;
    window.lucide?.createIcons();
    showToast(`Repeat: ${state.repeat}`);
  });

  const volumeSlider = document.getElementById('volume-slider');
  const muteBtn = document.getElementById('btn-mute');
  const syncMuteIcon = () => {
    muteBtn.innerHTML = `<i data-lucide="${audio.muted ? 'volume-x' : 'volume-2'}" class="lu-icon"></i>`;
    window.lucide?.createIcons();
  };
  audio.volume = Number(volumeSlider.value);
  volumeSlider.addEventListener('input', () => {
    audio.volume = Number(volumeSlider.value);
    audio.muted = audio.volume === 0;
    if (ytPlayer?.setVolume) {
      ytPlayer.setVolume(Math.round(audio.volume * 100));
      if (audio.muted) ytPlayer.mute();
      else ytPlayer.unMute();
    }
    syncMuteIcon();
  });
  muteBtn.addEventListener('click', () => {
    audio.muted = !audio.muted;
    if (ytPlayer) {
      if (audio.muted) ytPlayer.mute();
      else ytPlayer.unMute();
    }
    syncMuteIcon();
  });

  document.getElementById('btn-like-current').addEventListener('click', () => toggleLike(currentTrack()));
  document.getElementById('btn-download-current')?.addEventListener('click', () => downloadTrack(currentTrack()));

  // Full-page album/artist actions
  document.getElementById('collection-hero')?.addEventListener('click', (e) => {
    if (e.target.id === 'btn-col-play-all' && state.collectionData?.tracks?.length) {
      playTrackFromList(state.collectionData.tracks, 0);
    } else if (e.target.id === 'btn-col-dl-all' && state.collectionData?.tracks?.length) {
      downloadTrackList(state.collectionData.tracks, state.collectionData.title);
    }
  });
  document.getElementById('collection-page-tracks')?.addEventListener('click', (e) => {
    handleTrackInteraction(e, state.collectionData?.tracks || []);
  });

  // Quick Settings Popover
  const qsBtn = document.getElementById('btn-quick-settings');
  const qsPop = document.getElementById('quick-settings-popover');
  const dlInput = document.getElementById('custom-dl-server-input');
  if (dlInput) {
    dlInput.value = localStorage.getItem(CUSTOM_DL_KEY) || '';
    dlInput.addEventListener('change', () => {
      localStorage.setItem(CUSTOM_DL_KEY, dlInput.value.trim());
      showToast('Custom download server saved');
    });
  }
  qsBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    qsPop?.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (qsPop?.classList.contains('open') && !e.target.closest('.settings-popover-anchor')) {
      qsPop.classList.remove('open');
    }
  });

  // Drawer
  document.getElementById('btn-queue-drawer').addEventListener('click', () => openDrawer('queue'));
  document.getElementById('btn-lyrics-drawer').addEventListener('click', () => openDrawer('lyrics'));
  document.getElementById('btn-close-drawer').addEventListener('click', () => {
    document.getElementById('side-drawer').classList.remove('open');
  });
  document.querySelectorAll('.drawer-tab').forEach((t) => {
    t.addEventListener('click', () => {
      state.drawerTab = t.dataset.dtab;
      renderDrawerBody();
    });
  });
  document.getElementById('drawer-body').addEventListener('click', (e) => {
    if (e.target.id === 'btn-play-collection' && state.collectionData?.tracks?.length) {
      playTrackFromList(state.collectionData.tracks, 0);
      return;
    }
    if (e.target.closest('#collection-track-list')) {
      handleTrackInteraction(e, state.collectionData?.tracks || []);
      return;
    }
    const rmBtn = e.target.closest('[data-remove-q]');
    if (rmBtn) {
      e.stopPropagation();
      const idx = Number(rmBtn.dataset.removeQ);
      state.queue.splice(idx, 1);
      if (idx < state.queueIndex) state.queueIndex--;
      renderDrawerBody();
      return;
    }
    const row = e.target.closest('[data-q-idx]');
    if (row) {
      state.queueIndex = Number(row.dataset.qIdx);
      playCurrent();
    }
  });

  // Library & Playlists
  document.getElementById('btn-create-playlist').addEventListener('click', () => promptNewPlaylist());
  document.querySelectorAll('.lib-tab').forEach((t) => {
    t.addEventListener('click', () => {
      state.activeLibTab = t.dataset.libtab;
      renderLibraryView();
    });
  });
  document.getElementById('library-content').addEventListener('click', (e) => {
    const playPl = e.target.closest('[data-play-pl]');
    if (playPl) {
      const pl = state.playlists[Number(playPl.dataset.playPl)];
      if (pl?.tracks.length) playTrackFromList(pl.tracks, 0);
      else showToast('Playlist is empty');
      return;
    }
    const dlPl = e.target.closest('[data-dl-pl]');
    if (dlPl) {
      const pl = state.playlists[Number(dlPl.dataset.dlPl)];
      if (pl?.tracks.length) downloadTrackList(pl.tracks, pl.name);
      else showToast('Playlist is empty');
      return;
    }
    const delPl = e.target.closest('[data-del-pl]');
    if (delPl) {
      state.playlists.splice(Number(delPl.dataset.delPl), 1);
      saveLibrary();
      renderLibraryView();
      return;
    }
    handleTrackInteraction(e);
  });

  // Playlist modal
  const plModal = document.getElementById('playlist-modal');
  document.getElementById('btn-close-playlist-modal').addEventListener('click', () => plModal.classList.remove('open'));
  plModal.addEventListener('click', (e) => {
    if (e.target === plModal) plModal.classList.remove('open');
  });
  document.getElementById('playlist-modal-list').addEventListener('click', (e) => {
    const pick = e.target.closest('[data-pick-pl]');
    if (!pick || !state.pendingPlaylistTrack) return;
    const pl = state.playlists[Number(pick.dataset.pickPl)];
    if (pl) {
      if (!pl.tracks.some((t) => t.id === state.pendingPlaylistTrack.id)) {
        pl.tracks.push(state.pendingPlaylistTrack);
        saveLibrary();
      }
      showToast(`Added to "${pl.name}"`);
    }
    plModal.classList.remove('open');
  });
  document.getElementById('btn-quick-playlist-add').addEventListener('click', () => {
    const inp = document.getElementById('quick-playlist-name');
    if (inp.value.trim() && state.pendingPlaylistTrack) {
      createPlaylist(inp.value, state.pendingPlaylistTrack);
      inp.value = '';
      plModal.classList.remove('open');
    }
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (e.key === '/' && !typing && !document.getElementById('game-modal').classList.contains('open')) {
      e.preventDefault();
      document.getElementById('global-search-input').focus();
    } else if (e.code === 'Space' && !typing && !document.getElementById('game-modal').classList.contains('open')) {
      e.preventDefault();
      playPauseBtn.click();
    }
  });
}

/* ---------- oneko.js Cat Cursor Pet ---------- */
function setupOnekoToggle() {
  const btn = document.getElementById('btn-toggle-oneko');
  if (!btn) return;
  let enabled = localStorage.getItem(ONEKO_KEY) === '1';

  const applyOneko = () => {
    btn.classList.toggle('accent', enabled);
    btn.textContent = enabled ? 'on' : 'off';
    const existing = document.getElementById('oneko');
    if (enabled) {
      if (existing) {
        existing.style.display = 'block';
      } else if (!document.getElementById('oneko-script')) {
        const s = document.createElement('script');
        s.id = 'oneko-script';
        s.src = '/vendor/oneko/oneko.js';
        document.body.appendChild(s);
      }
    } else if (existing) {
      existing.style.display = 'none';
    }
  };

  btn.addEventListener('click', () => {
    enabled = !enabled;
    localStorage.setItem(ONEKO_KEY, enabled ? '1' : '0');
    applyOneko();
    showToast(enabled ? 'oneko.js cat pet enabled!' : 'Cat pet hidden');
  });

  if (enabled) applyOneko();
}

/* ---------- Boot ---------- */
updateGreeting();
loadLocalLibrary();
setupEvents();
setupOnekoToggle();
updateLikedCount();
renderSidebarPlaylists();
renderRecent();
loadDailyCharts(false);

initBackgrounds();
initGames({ showToast });
initProxy({ showToast });
initChat({
  showToast,
  onPlaySongQuery: (songQuery) => performSearch(songQuery, true)
});

if (window.lucide?.createIcons) {
  window.lucide.createIcons();
}

syncLibraryFromServer();
