import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import CryptoJS from 'crypto-js';
import { getDataDir } from './storage.js';

const execFileAsync = promisify(execFile);

const MP3_CACHE_DIR = getDataDir('mp3-cache');
const MAX_CACHED_MP3S = 150;
let ytDlpAvailablePromise = null;
let invidiousCache = { hosts: [], expiresAt: 0 };
let lastGoodInvidiousHost = 'yt.chocolatemoo53.com';
const invidiousStreamCache = new Map();

const FALLBACK_INVIDIOUS_HOSTS = [
  'yt.chocolatemoo53.com',
  'inv.nadeko.net'
];

async function getInvidiousHosts() {
  if (invidiousCache.hosts.length && invidiousCache.expiresAt > Date.now()) {
    return invidiousCache.hosts;
  }
  try {
    const res = await fetch('https://api.invidious.io/instances.json?sort_by=health', {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(2500)
    });
    if (res.ok) {
      const list = await res.json();
      const hosts = list
        .filter((item) => Array.isArray(item) && item[1]?.api && item[1]?.type === 'https')
        .map((item) => item[0])
        .slice(0, 6);
      const merged = [...new Set([lastGoodInvidiousHost, ...FALLBACK_INVIDIOUS_HOSTS, ...hosts])];
      invidiousCache = { hosts: merged, expiresAt: Date.now() + 30 * 60 * 1000 };
      return merged;
    }
  } catch {
    // Use built-in fallback list
  }
  return [...new Set([lastGoodInvidiousHost, ...FALLBACK_INVIDIOUS_HOSTS])];
}

async function probeInvidiousHost(host, videoId, headers) {
  const localUrl =
    host === 'yt.chocolatemoo53.com'
      ? `https://yt-comp1.chocolatemoo53.com/companion/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`
      : `https://${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`;
  const localReq = (async () => {
    const res = await fetch(localUrl, { headers, redirect: 'follow', signal: AbortSignal.timeout(4500) });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if ((res.ok || res.status === 206) && (ct.includes('audio') || ct.includes('octet-stream'))) {
      lastGoodInvidiousHost = host;
      if (res.url && res.url.startsWith('http')) {
        invidiousStreamCache.set(videoId, { url: res.url, expiresAt: Date.now() + 30 * 60 * 1000 });
      }
      return res;
    }
    res.body?.cancel().catch(() => {});
    throw new Error(`Host ${host} local -> ${res.status}`);
  })();

  const apiReq = (async () => {
    const infoRes = await fetch(
      `https://${host}/api/v1/videos/${encodeURIComponent(videoId)}?local=true&fields=adaptiveFormats`,
      { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(4000) }
    );
    if (!infoRes.ok) throw new Error(`Host ${host} API -> ${infoRes.status}`);
    const info = await infoRes.json();
    const fmts = (info.adaptiveFormats || []).filter(
      (f) => f.url && String(f.type || '').includes('audio/mp4')
    );
    const best = fmts[0] || (info.adaptiveFormats || []).find((f) => f.url && String(f.type || '').includes('audio'));
    if (!best?.url) throw new Error(`Host ${host} no audio`);

    const audioRes = await fetch(best.url, { headers, signal: AbortSignal.timeout(3800) });
    if (audioRes.ok || audioRes.status === 206) {
      lastGoodInvidiousHost = host;
      invidiousStreamCache.set(videoId, { url: best.url, expiresAt: Date.now() + 20 * 60 * 1000 });
      return audioRes;
    }
    audioRes.body?.cancel().catch(() => {});
    throw new Error(`Host ${host} audio -> ${audioRes.status}`);
  })();

  return Promise.any([localReq, apiReq]);
}

function decryptSaavnMediaUrl(enc) {
  const key = CryptoJS.enc.Utf8.parse('38346591');
  const dec = CryptoJS.DES.decrypt({ ciphertext: CryptoJS.enc.Base64.parse(enc) }, key, {
    mode: CryptoJS.mode.ECB,
    padding: CryptoJS.pad.Pkcs7
  }).toString(CryptoJS.enc.Utf8);
  return dec.replace('_96.mp4', '_320.mp4').replace('http://', 'https://');
}

async function findJioSaavnDirectUrl(query, title) {
  if (!query) return '';
  try {
    const res = await fetch(
      `https://www.jiosaavn.com/api.php?__call=search.getResults&_format=json&_marker=0&cc=in&includeMetaTags=1&q=${encodeURIComponent(query)}`,
      { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(3500) }
    );
    if (!res.ok) return '';
    const data = await res.json();
    const wantTitle = String(title || query).toLowerCase().replace(/[^a-z0-9]/g, '');
    const hit = (data.results || []).find((item) => {
      if (!item?.encrypted_media_url) return false;
      const got = String(item.song || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      return got && (got === wantTitle || got.startsWith(wantTitle) || wantTitle.startsWith(got));
    });
    return hit ? decryptSaavnMediaUrl(hit.encrypted_media_url) : '';
  } catch {
    return '';
  }
}

async function tryJioSaavnAudioResponse(query, title, rangeHeader = '') {
  const mediaUrl = await findJioSaavnDirectUrl(query, title);
  if (!mediaUrl) return null;
  try {
    const headers = { 'User-Agent': BROWSER_UA };
    if (rangeHeader) headers.Range = rangeHeader;
    const audioRes = await fetch(mediaUrl, { headers, signal: AbortSignal.timeout(5000) });
    if (audioRes.ok || audioRes.status === 206) return audioRes;
    audioRes.body?.cancel().catch(() => {});
  } catch {
    return null;
  }
  return null;
}

async function fetchInvidiousAudioResponse(videoId, rangeHeader = '') {
  const headers = { 'User-Agent': BROWSER_UA };
  if (rangeHeader) headers.Range = rangeHeader;

  // Fast path: reuse cached stream URL for this videoId (subsequent chunks take ~200ms)
  const cached = invidiousStreamCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    try {
      const fastRes = await fetch(cached.url, { headers, signal: AbortSignal.timeout(4500) });
      if (fastRes.ok || fastRes.status === 206) return fastRes;
      fastRes.body?.cancel().catch(() => {});
    } catch {
      invidiousStreamCache.delete(videoId);
    }
  }

  // Immediately race core hosts in parallel so we stay well below Vercel's 10s limit
  const immediateHosts = [...new Set([lastGoodInvidiousHost, ...FALLBACK_INVIDIOUS_HOSTS])].slice(0, 4);
  try {
    return await Promise.any(immediateHosts.map((h) => probeInvidiousHost(h, videoId, headers)));
  } catch {
    throw new Error('Serverless mirrors blocked or timed out');
  }
}

export async function hasYtDlp() {
  if (process.env.VERCEL) return false;
  if (ytDlpAvailablePromise) return ytDlpAvailablePromise;
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const check = execFileAsync(cmd, ['yt-dlp'], { timeout: 3000 })
    .then(() => true)
    .catch(() => false);
  ytDlpAvailablePromise = check;
  return check;
}

// x8rr/music YouTube Music Innertube settings ("songs only" filter)
const YTM_BASE = (process.env.YTM_BASE || 'https://music.youtube.com').replace(/\/+$/, '');
const INNERTUBE_CLIENT_VERSION = '1.20260927.17.00';
const SONGS_ONLY_PARAMS = 'EgWKAQIIAWoKEAkQBRALEAoQBA==';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36';

const searchCache = new Map();
const inflightDownloads = new Map();

function innertubeHeaders() {
  const origin = new URL(YTM_BASE).origin;
  return {
    'Content-Type': 'application/json',
    'X-Origin': origin,
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': BROWSER_UA,
    'Accept-Language': 'en-US,en;q=0.9',
    'X-Youtube-Client-Name': '67',
    'X-Youtube-Client-Version': INNERTUBE_CLIENT_VERSION
  };
}

function collectListItems(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) collectListItems(child, out);
    return;
  }
  if (node.musicResponsiveListItemRenderer) {
    out.push(node.musicResponsiveListItemRenderer);
  }
  for (const val of Object.values(node)) {
    collectListItems(val, out);
  }
}

function parseDurationText(value) {
  const parts = String(value).split(':').map(Number);
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
  if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  return 0;
}

function parseInnertubeItem(item) {
  const columns = item.flexColumns || [];
  const runs = columns[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  if (!runs?.[0]) return null;

  const first = runs[0];
  const videoId =
    first.navigationEndpoint?.watchEndpoint?.videoId ||
    item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
      ?.watchEndpoint?.videoId;

  if (!videoId || !first.text) return null;

  const runsMeta = columns[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
  const fields = [];
  let field = '';
  for (const run of runsMeta) {
    if (run.text === ' • ') {
      if (field.trim()) fields.push(field.trim());
      field = '';
    } else {
      field += run.text;
    }
  }
  if (field.trim()) fields.push(field.trim());

  let durationMs = 0;
  const rest = [];
  for (const text of fields) {
    if (!durationMs && /^\d+(:\d{2}){1,2}$/.test(text)) {
      durationMs = parseDurationText(text);
    } else if (!/^\d{4}$/.test(text)) {
      rest.push(text);
    }
  }

  const thumbs = item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
  const bestThumb = thumbs[thumbs.length - 1]?.url;
  const artwork = !bestThumb
    ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    : /\.(googleusercontent|ggpht)\.com\//.test(bestThumb)
      ? `${bestThumb.split('=')[0]}=w544-h544-l90`
      : bestThumb;

  return {
    id: `ytm:${videoId}`,
    videoId,
    title: first.text,
    artist: (rest[0] || 'YouTube Music').replace(/ - Topic$/, ''),
    album: rest[1] || 'Single',
    artwork,
    durationMs,
    genre: 'MP3',
    source: 'ytm'
  };
}

export async function searchYtm(query, limit = 20) {
  const clean = (query || '').trim();
  if (!clean) return [];

  const cacheKey = `ytm:${clean.toLowerCase()}:${limit}`;
  const cached = searchCache.get(cacheKey);
  if (cached && cached.exp > Date.now()) return cached.items;

  const res = await fetch(`${YTM_BASE}/youtubei/v1/search?prettyPrint=false`, {
    method: 'POST',
    headers: innertubeHeaders(),
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: INNERTUBE_CLIENT_VERSION,
          hl: 'en',
          gl: 'US'
        }
      },
      query: clean,
      params: SONGS_ONLY_PARAMS
    }),
    signal: AbortSignal.timeout(8000)
  });

  if (!res.ok) throw new Error(`YTM search failed (${res.status})`);
  const data = await res.json();
  const renderers = [];
  collectListItems(data, renderers);

  const seen = new Set();
  const tracks = [];
  for (const r of renderers) {
    const parsed = parseInnertubeItem(r);
    if (!parsed || seen.has(parsed.videoId)) continue;
    seen.add(parsed.videoId);
    tracks.push(parsed);
    if (tracks.length >= limit) break;
  }

  if (tracks.length) {
    searchCache.set(cacheKey, { items: tracks, exp: Date.now() + 15 * 60 * 1000 });
  }
  return tracks;
}

function upgradeArtwork(url) {
  if (!url) return '';
  return url
    .replace(/\/\d+x\d+bb\.(jpg|png|webp)/i, '/600x600bb.$1')
    .replace(/\/\d+x\d+-\d+\.(jpg|png|webp)/i, '/600x600bb.$1');
}

export function normalizeItunesTrack(item) {
  return {
    id: `itunes:${item.trackId}`,
    videoId: null,
    title: item.trackName || 'Unknown Title',
    artist: item.artistName || 'Unknown Artist',
    album: item.collectionName || 'Single',
    artwork: upgradeArtwork(item.artworkUrl100 || item.artworkUrl60 || ''),
    durationMs: item.trackTimeMillis || 0,
    genre: item.primaryGenreName || 'MP3',
    source: 'itunes'
  };
}

export function normalizeRssEntry(entry, genre = 'Top Charts') {
  const id = entry?.id?.attributes?.['im:id'] || `${Date.now()}-${Math.random()}`;
  const images = entry?.['im:image'] || [];
  const rawArt = images[images.length - 1]?.label || images[0]?.label || '';
  return {
    id: `itunes:${id}`,
    videoId: null,
    title: entry?.['im:name']?.label || 'Unknown Title',
    artist: entry?.['im:artist']?.label || 'Unknown Artist',
    album: entry?.['im:collection']?.['im:name']?.label || 'Top Charts',
    artwork: upgradeArtwork(rawArt),
    durationMs: 0,
    genre: entry?.category?.attributes?.label || genre,
    source: 'itunes'
  };
}

export async function searchItunes(query, limit = 16) {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=${limit}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'PulseWave/1.0' },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`iTunes search failed (${res.status})`);
  const data = await res.json();
  return (data.results || [])
    .filter((item) => item.trackId && item.trackName)
    .map(normalizeItunesTrack);
}

async function searchDeezerTracks(query, limit = 16) {
  try {
    const res = await fetch(
      `https://api.deezer.com/search/track?q=${encodeURIComponent(query)}&limit=${limit}`,
      { headers: { 'User-Agent': 'PulseWave/1.0' }, signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.data || [])
      .filter((t) => t.id && t.title)
      .map((t) => ({
        id: `dz:${t.id}`,
        videoId: null,
        title: t.title,
        artist: t.artist?.name || 'Unknown Artist',
        album: t.album?.title || 'Single',
        artwork: t.album?.cover_big || t.album?.cover_medium || '',
        durationMs: t.duration ? t.duration * 1000 : 0,
        explicit: Boolean(t.explicit_lyrics),
        genre: 'MP3',
        source: 'deezer'
      }));
  } catch {
    return [];
  }
}

export async function searchAlbums(query, limit = 12) {
  const [dzRes, itRes] = await Promise.allSettled([
    fetch(`https://api.deezer.com/search/album?q=${encodeURIComponent(query)}&limit=${limit}`, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    }).then((r) => (r.ok ? r.json() : { data: [] })),
    fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=album&limit=${limit}`,
      { headers: { 'User-Agent': 'PulseWave/1.0' }, signal: AbortSignal.timeout(6000) }
    ).then((r) => (r.ok ? r.json() : { results: [] }))
  ]);

  const combined = [];
  const seen = new Set();

  if (dzRes.status === 'fulfilled') {
    for (const a of dzRes.value?.data || []) {
      if (!a.id || !a.title) continue;
      const key = `${a.title.toLowerCase()}::${(a.artist?.name || '').toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({
        id: `dz:${a.id}`,
        title: a.title,
        artist: a.artist?.name || 'Unknown Artist',
        artwork: a.cover_big || a.cover_medium || '',
        trackCount: a.nb_tracks || 0,
        year: ''
      });
    }
  }

  if (itRes.status === 'fulfilled') {
    for (const a of itRes.value?.results || []) {
      if (!a.collectionId || !a.collectionName) continue;
      const key = `${a.collectionName.toLowerCase()}::${(a.artistName || '').toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({
        id: String(a.collectionId),
        title: a.collectionName,
        artist: a.artistName || 'Unknown Artist',
        artwork: upgradeArtwork(a.artworkUrl100 || a.artworkUrl60 || ''),
        trackCount: a.trackCount || 0,
        year: a.releaseDate ? a.releaseDate.slice(0, 4) : ''
      });
    }
  }

  return combined.slice(0, limit);
}

export async function searchArtists(query, limit = 8) {
  const [dzRes, itRes] = await Promise.allSettled([
    fetch(`https://api.deezer.com/search/artist?q=${encodeURIComponent(query)}&limit=${limit}`, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    }).then((r) => (r.ok ? r.json() : { data: [] })),
    fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=musicArtist&limit=${limit}`,
      { headers: { 'User-Agent': 'PulseWave/1.0' }, signal: AbortSignal.timeout(6000) }
    ).then((r) => (r.ok ? r.json() : { results: [] }))
  ]);

  const out = [];
  const seen = new Set();

  if (dzRes.status === 'fulfilled') {
    for (const a of dzRes.value?.data || []) {
      if (!a.id || !a.name) continue;
      const key = a.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: `dz:${a.id}`, name: a.name, genre: 'Artist' });
    }
  }
  if (itRes.status === 'fulfilled') {
    for (const a of itRes.value?.results || []) {
      if (!a.artistId || !a.artistName) continue;
      const key = a.artistName.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: String(a.artistId),
        name: a.artistName,
        genre: a.primaryGenreName || 'Music'
      });
    }
  }
  return out.slice(0, limit);
}

export async function getAlbumTracks(albumId) {
  const rawId = String(albumId || '');
  if (rawId.startsWith('dz:')) {
    const dzId = rawId.slice(3);
    const res = await fetch(`https://api.deezer.com/album/${encodeURIComponent(dzId)}`, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`Album lookup failed (${res.status})`);
    const ad = await res.json();
    const art = ad.cover_big || ad.cover_medium || '';
    const tracks = (ad.tracks?.data || []).map((t) => ({
      id: `dz:${t.id}`,
      videoId: null,
      title: t.title,
      artist: t.artist?.name || ad.artist?.name || 'Artist',
      album: ad.title || 'Album',
      artwork: art,
      durationMs: t.duration ? t.duration * 1000 : 0,
      explicit: Boolean(t.explicit_lyrics),
      genre: 'MP3',
      source: 'deezer'
    }));
    return {
      album: {
        id: rawId,
        title: ad.title || 'Album',
        artist: ad.artist?.name || 'Artist',
        artwork: art,
        year: ad.release_date ? ad.release_date.slice(0, 4) : ''
      },
      tracks
    };
  }

  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(rawId)}&entity=song`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'PulseWave/1.0' },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`Album lookup failed (${res.status})`);
  const data = await res.json();
  const list = data.results || [];
  const albumInfo = list.find((r) => r.wrapperType === 'collection') || {};
  const tracks = list.filter((r) => r.wrapperType === 'track' && r.trackName).map(normalizeItunesTrack);
  return {
    album: {
      id: rawId,
      title: albumInfo.collectionName || tracks[0]?.album || 'Album',
      artist: albumInfo.artistName || tracks[0]?.artist || 'Artist',
      artwork: upgradeArtwork(albumInfo.artworkUrl100 || tracks[0]?.artwork || ''),
      year: albumInfo.releaseDate ? albumInfo.releaseDate.slice(0, 4) : ''
    },
    tracks
  };
}

export async function getArtistTopTracks(artistId) {
  const rawId = String(artistId || '');
  if (rawId.startsWith('dz:')) {
    const dzId = rawId.slice(3);
    const [artistRes, topRes] = await Promise.all([
      fetch(`https://api.deezer.com/artist/${encodeURIComponent(dzId)}`, {
        headers: { 'User-Agent': 'PulseWave/1.0' },
        signal: AbortSignal.timeout(8000)
      }),
      fetch(`https://api.deezer.com/artist/${encodeURIComponent(dzId)}/top?limit=25`, {
        headers: { 'User-Agent': 'PulseWave/1.0' },
        signal: AbortSignal.timeout(8000)
      })
    ]);
    const aInfo = artistRes.ok ? await artistRes.json() : {};
    const topData = topRes.ok ? await topRes.json() : { data: [] };
    const tracks = (topData.data || []).map((t) => ({
      id: `dz:${t.id}`,
      videoId: null,
      title: t.title,
      artist: t.artist?.name || aInfo.name || 'Artist',
      album: t.album?.title || 'Single',
      artwork: t.album?.cover_big || t.album?.cover_medium || aInfo.picture_big || '',
      durationMs: t.duration ? t.duration * 1000 : 0,
      explicit: Boolean(t.explicit_lyrics),
      genre: 'MP3',
      source: 'deezer'
    }));
    return {
      artist: {
        id: rawId,
        name: aInfo.name || tracks[0]?.artist || 'Artist',
        genre: 'Artist',
        artwork: aInfo.picture_big || tracks[0]?.artwork || ''
      },
      tracks
    };
  }

  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(rawId)}&entity=song&limit=20`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'PulseWave/1.0' },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`Artist lookup failed (${res.status})`);
  const data = await res.json();
  const list = data.results || [];
  const artistInfo = list.find((r) => r.wrapperType === 'artist') || {};
  const tracks = list.filter((r) => r.wrapperType === 'track' && r.trackName).map(normalizeItunesTrack);
  return {
    artist: {
      id: rawId,
      name: artistInfo.artistName || tracks[0]?.artist || 'Artist',
      genre: artistInfo.primaryGenreName || 'Music',
      artwork: tracks[0]?.artwork || ''
    },
    tracks
  };
}

export async function searchYoutube(query, limit = 14) {
  if (!(await hasYtDlp())) {
    // Serverless / no-yt-dlp fallback: query YouTube Music innertube without SONGS_ONLY filter
    const res = await fetch(`${YTM_BASE}/youtubei/v1/search?prettyPrint=false`, {
      method: 'POST',
      headers: innertubeHeaders(),
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: INNERTUBE_CLIENT_VERSION,
            hl: 'en',
            gl: 'US'
          }
        },
        query
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return searchItunes(query, limit);
    const data = await res.json();
    const renderers = [];
    collectListItems(data, renderers);
    const seen = new Set();
    const out = [];
    for (const r of renderers) {
      const parsed = parseInnertubeItem(r);
      if (!parsed || seen.has(parsed.videoId)) continue;
      seen.add(parsed.videoId);
      out.push(parsed);
      if (out.length >= limit) break;
    }
    return out.length ? out : searchItunes(query, limit);
  }

  const searchArg = `ytsearch${limit}:${query}`;
  const { stdout } = await execFileAsync(
    'yt-dlp',
    ['--no-warnings', '--flat-playlist', '--dump-single-json', searchArg],
    { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }
  );
  const parsed = JSON.parse(stdout);
  const entries = parsed.entries || [];
  return entries
    .filter((entry) => entry && entry.id)
    .map((entry) => {
      const thumbnails = entry.thumbnails || [];
      const bestThumb =
        thumbnails[thumbnails.length - 1]?.url || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;
      return {
        id: `yt:${entry.id}`,
        videoId: entry.id,
        title: entry.title || 'Untitled Track',
        artist: entry.uploader || entry.channel || 'YouTube Audio',
        album: 'Global MP3',
        artwork: bestThumb,
        durationMs: entry.duration ? Math.round(entry.duration * 1000) : 0,
        genre: 'MP3',
        source: 'youtube'
      };
    });
}

export async function searchMusic(query, mode = 'smart') {
  const clean = (query || '').trim();
  if (!clean) return [];

  if (mode === 'youtube' || mode === 'deep') {
    return searchYoutube(clean, 14);
  }

  // Run YTM songs-only + Deezer + iTunes in parallel so brand-new releases and deep cuts both appear
  const [ytmRes, dzRes, itRes] = await Promise.allSettled([
    searchYtm(clean, 18),
    searchDeezerTracks(clean, 16),
    searchItunes(clean, 12)
  ]);

  const ytm = ytmRes.status === 'fulfilled' ? ytmRes.value : [];
  const dz = dzRes.status === 'fulfilled' ? dzRes.value : [];
  const it = itRes.status === 'fulfilled' ? itRes.value : [];

  const merged = [];
  const seen = new Set();
  for (const t of [...ytm, ...dz, ...it]) {
    const key = `${t.title.toLowerCase()}::${t.artist.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(t);
  }

  if (merged.length > 0) return merged.slice(0, 28);
  return searchYoutube(clean, 14);
}

async function scrapeYoutubeVideoId(query) {
  try {
    const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: AbortSignal.timeout(7000)
    });
    if (!res.ok) return '';
    const html = await res.text();
    const match = /"videoId":"([a-zA-Z0-9_-]{11})"/.exec(html);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

async function searchInvidiousVideoId(query) {
  try {
    const res = await fetch(
      `https://yt.chocolatemoo53.com/api/v1/search?q=${encodeURIComponent(query)}&type=video`,
      { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(3500) }
    );
    if (!res.ok) return '';
    const list = await res.json();
    return Array.isArray(list) && list[0]?.videoId ? list[0].videoId : '';
  } catch {
    return '';
  }
}

async function resolveVideoIdForQuery(query) {
  // Race YTM songs-only + Invidious search in parallel so blocked hosts never waste 8s
  try {
    const vid = await Promise.any([
      searchYtm(query, 3).then((r) => {
        if (r[0]?.videoId) return r[0].videoId;
        throw new Error('no ytm hit');
      }),
      searchInvidiousVideoId(`${query} audio`).then((id) => {
        if (id) return id;
        throw new Error('no inv hit');
      })
    ]);
    if (vid) return vid;
  } catch {
    // Fall through
  }

  try {
    const yt = await searchYoutube(`${query} official audio`, 1);
    if (yt[0]?.videoId) return yt[0].videoId;
  } catch {
    // Fall through
  }
  const scraped = await scrapeYoutubeVideoId(`${query} official audio`);
  if (scraped) return scraped;
  return '';
}

export async function getDownloadInfo({ videoId, query, title }) {
  if (await hasYtDlp()) {
    return { mode: 'mp3', videoId: videoId || '' };
  }

  let cleanId = videoId ? String(videoId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
  const [saavnUrl, resolvedId] = await Promise.all([
    findJioSaavnDirectUrl(query, title),
    cleanId ? Promise.resolve(cleanId) : query ? resolveVideoIdForQuery(query) : Promise.resolve('')
  ]);
  cleanId = resolvedId;

  const directUrls = [];
  if (saavnUrl) directUrls.push(saavnUrl);
  if (cleanId) {
    try {
      const infoRes = await fetch(
        `https://yt.chocolatemoo53.com/api/v1/videos/${encodeURIComponent(cleanId)}?local=true&fields=adaptiveFormats`,
        { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(4000) }
      );
      if (infoRes.ok) {
        const info = await infoRes.json();
        const fmts = (info.adaptiveFormats || []).filter((f) => f.url && String(f.type || '').includes('audio/mp4'));
        const af = fmts.find((f) => String(f.itag) === '140') || fmts[0];
        if (af?.url) directUrls.push(af.url);
      }
    } catch {
      // Fall through to CORS-enabled companion nodes
    }
    const idParam = encodeURIComponent(cleanId);
    for (const comp of ['yt-comp1', 'yt-comp2', 'yt-comp3', 'yt-comp5']) {
      directUrls.push(`https://${comp}.chocolatemoo53.com/companion/latest_version?id=${idParam}&itag=140&local=true`);
    }
  }

  return {
    mode: 'direct',
    videoId: cleanId,
    directUrls
  };
}

async function pruneMp3Cache() {
  try {
    const files = await fs.readdir(MP3_CACHE_DIR);
    const mp3s = files.filter((f) => f.endsWith('.mp3'));
    if (mp3s.length <= MAX_CACHED_MP3S) return;
    const stats = await Promise.all(
      mp3s.map(async (name) => {
        const full = path.join(MP3_CACHE_DIR, name);
        const st = await fs.stat(full).catch(() => null);
        return st ? { full, mtime: st.mtimeMs } : null;
      })
    );
    const valid = stats.filter(Boolean).sort((a, b) => a.mtime - b.mtime);
    const removeCount = valid.length - MAX_CACHED_MP3S;
    for (let i = 0; i < removeCount; i++) {
      await fs.unlink(valid[i].full).catch(() => {});
    }
  } catch {
    // ignore
  }
}

export async function ensureMp3File({ videoId, query }) {
  let cleanId = videoId ? String(videoId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
  if (!cleanId && query) {
    cleanId = await resolveVideoIdForQuery(query);
  }
  if (!cleanId) throw new Error('Missing videoId or search query');

  await fs.mkdir(MP3_CACHE_DIR, { recursive: true });
  const finalPath = path.join(MP3_CACHE_DIR, `${cleanId}.mp3`);

  try {
    const st = await fs.stat(finalPath);
    if (st.size > 1024) return finalPath;
  } catch {
    // Need to download & convert to MP3
  }

  if (inflightDownloads.has(cleanId)) {
    return inflightDownloads.get(cleanId);
  }

  const job = (async () => {
    const tmpTemplate = path.join(MP3_CACHE_DIR, `${cleanId}.tmp.%(ext)s`);
    const expectedTmpMp3 = path.join(MP3_CACHE_DIR, `${cleanId}.tmp.mp3`);
    const watchUrl = `https://www.youtube.com/watch?v=${cleanId}`;

    await execFileAsync(
      'yt-dlp',
      [
        '--no-warnings',
        '--no-playlist',
        '-f',
        'bestaudio/best',
        '-x',
        '--audio-format',
        'mp3',
        '--audio-quality',
        '320K',
        '--add-metadata',
        '-o',
        tmpTemplate,
        watchUrl
      ],
      { timeout: 60000, maxBuffer: 4 * 1024 * 1024 }
    );

    await fs.rename(expectedTmpMp3, finalPath);
    pruneMp3Cache().catch(() => {});
    return finalPath;
  })();

  inflightDownloads.set(cleanId, job);
  try {
    return await job;
  } finally {
    inflightDownloads.delete(cleanId);
  }
}

export async function resolvePlayback({ videoId, query }) {
  let cleanId = videoId ? String(videoId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
  if (!cleanId && query) {
    cleanId = await resolveVideoIdForQuery(query);
  }
  const canMp3 = await hasYtDlp();
  if (!cleanId) {
    if (!canMp3 && query) {
      return { mode: 'yt-search', query };
    }
    throw new Error('Could not find playable track');
  }
  return {
    mode: canMp3 ? 'mp3' : 'yt-embed',
    videoId: cleanId
  };
}

export async function proxyAudioStream(req, res, params) {
  const videoId = params.get('videoId') || '';
  const query = params.get('q') || '';

  if (!(await hasYtDlp())) {
    const resolved = await resolvePlayback({ videoId, query });
    res.writeHead(501, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(resolved));
    return;
  }

  const mp3Path = await ensureMp3File({ videoId, query });
  const stat = await fs.stat(mp3Path);
  const totalSize = stat.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
    if (start > end || start >= totalSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
      res.end();
      return;
    }

    res.writeHead(206, {
      'Content-Type': 'audio/mpeg',
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400'
    });
    const stream = createReadStream(mp3Path, { start, end });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': totalSize,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400'
  });
  const stream = createReadStream(mp3Path);
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}

function sanitizeFilename(name) {
  return String(name || 'track')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

async function buildTaggedTempMp3(srcMp3, { title, artist, album, artwork }) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outPath = path.join(MP3_CACHE_DIR, `dl-${stamp}.mp3`);
  let coverPath = '';

  try {
    if (artwork && /^https?:\/\//i.test(artwork)) {
      const imgRes = await fetch(artwork, {
        headers: { 'User-Agent': 'PulseWave/1.0' },
        signal: AbortSignal.timeout(5000)
      });
      if (imgRes.ok) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 100) {
          coverPath = path.join(MP3_CACHE_DIR, `cover-${stamp}.jpg`);
          await fs.writeFile(coverPath, buf);
        }
      }
    }

    const args = ['-y', '-i', srcMp3];
    if (coverPath) {
      args.push('-i', coverPath, '-map', '0:a', '-map', '1:v', '-c:v', 'mjpeg', '-disposition:v:0', 'attached_pic');
    } else {
      args.push('-map', '0:a');
    }
    args.push('-c:a', 'copy', '-id3v2_version', '3');
    if (title) args.push('-metadata', `title=${title}`);
    if (artist) args.push('-metadata', `artist=${artist}`);
    if (album) args.push('-metadata', `album=${album}`);
    args.push(outPath);

    await execFileAsync('ffmpeg', args, { timeout: 15000 });
    return {
      filePath: outPath,
      cleanup: async () => {
        await fs.unlink(outPath).catch(() => {});
        if (coverPath) await fs.unlink(coverPath).catch(() => {});
      }
    };
  } catch {
    await fs.unlink(outPath).catch(() => {});
    if (coverPath) await fs.unlink(coverPath).catch(() => {});
    return { filePath: srcMp3, cleanup: async () => {} };
  }
}

export async function downloadTaggedMp3(req, res, params) {
  const videoId = params.get('videoId') || '';
  const query = params.get('q') || '';
  const title = (params.get('title') || '').trim();
  const artist = (params.get('artist') || '').trim();
  const album = (params.get('album') || '').trim();
  const artwork = (params.get('artwork') || '').trim();

  if (!(await hasYtDlp())) {
    const rangeHeader = req.headers.range || '';
    let upstream = await tryJioSaavnAudioResponse(query, title, rangeHeader);
    let cleanId = videoId ? String(videoId).replace(/[^a-zA-Z0-9_-]/g, '') : '';

    if (!upstream) {
      if (!cleanId && query) {
        cleanId = await resolveVideoIdForQuery(query);
      }
      if (!cleanId) {
        res.writeHead(404, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ error: 'Could not find a matching track to download.' }));
        return;
      }
      try {
        upstream = await fetchInvidiousAudioResponse(cleanId, rangeHeader);
      } catch (err) {
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ error: err?.message || 'Serverless mirror unavailable', videoId: cleanId }));
        return;
      }
    }

    const rawName = artist && title ? `${artist} - ${title}` : title || query || cleanId || 'song';
    const safeBase = sanitizeFilename(rawName);
    const headers = {
      'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
      'Content-Disposition': `attachment; filename="${safeBase}.m4a"`,
      'X-Audio-Format': 'mp4',
      'X-Video-Id': cleanId || '',
      'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Disposition, Content-Range, Content-Length, X-Audio-Format, X-Video-Id',
      'Cache-Control': 'no-store'
    };
    const cl = upstream.headers.get('content-length');
    if (cl) headers['Content-Length'] = cl;
    const cr = upstream.headers.get('content-range');
    if (cr) headers['Content-Range'] = cr;

    res.writeHead(upstream.status, headers);
    if (!upstream.body) {
      res.end();
      return;
    }
    const nodeStream = Readable.fromWeb(upstream.body);
    req.on('close', () => nodeStream.destroy());
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
    return;
  }

  const baseMp3 = await ensureMp3File({ videoId, query });
  const shouldTag = Boolean(title || artist || album || artwork);
  const { filePath, cleanup } = shouldTag
    ? await buildTaggedTempMp3(baseMp3, { title, artist, album, artwork })
    : { filePath: baseMp3, cleanup: async () => {} };

  const stat = await fs.stat(filePath);
  const rawName = artist && title ? `${artist} - ${title}` : title || query || videoId || 'song';
  const safeName = `${sanitizeFilename(rawName)}.mp3`;

  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'X-Audio-Format': 'mp3',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition, X-Audio-Format',
    'Cache-Control': 'no-store'
  });

  const stream = createReadStream(filePath);
  const done = () => {
    cleanup().catch(() => {});
  };
  req.on('close', () => {
    stream.destroy();
    done();
  });
  stream.on('close', done);
  stream.on('error', done);
  stream.pipe(res);
}

export async function fetchLyrics(artist, title) {
  const cleanArtist = (artist || '').trim();
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return { plainLyrics: '', syncedLyrics: '' };

  try {
    const exactUrl = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(cleanArtist)}&track_name=${encodeURIComponent(cleanTitle)}`;
    const exactRes = await fetch(exactUrl, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    });
    if (exactRes.ok) {
      const data = await exactRes.json();
      if (data.plainLyrics || data.syncedLyrics) {
        return {
          plainLyrics: data.plainLyrics || '',
          syncedLyrics: data.syncedLyrics || ''
        };
      }
    }
  } catch {
    // Fallback to fuzzy search
  }

  try {
    const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(`${cleanArtist} ${cleanTitle}`)}`;
    const searchRes = await fetch(searchUrl, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    });
    if (searchRes.ok) {
      const list = await searchRes.json();
      const hit = Array.isArray(list) ? list.find((item) => item.plainLyrics || item.syncedLyrics) : null;
      if (hit) {
        return {
          plainLyrics: hit.plainLyrics || '',
          syncedLyrics: hit.syncedLyrics || ''
        };
      }
    }
  } catch {
    // Ignore errors
  }

  return { plainLyrics: '', syncedLyrics: '' };
}
