import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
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
  'inv.nadeko.net',
  'yewtu.be',
  'invidious.nerdvpn.de'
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
  const res = await fetch(
    `https://${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`,
    {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(4500)
    }
  );
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if ((res.ok || res.status === 206) && (ct.includes('audio') || ct.includes('octet-stream'))) {
    lastGoodInvidiousHost = host;
    if (res.url && res.url.startsWith('http')) {
      invidiousStreamCache.set(videoId, { url: res.url, expiresAt: Date.now() + 30 * 60 * 1000 });
    }
    return res;
  }
  res.body?.cancel().catch(() => {});
  throw new Error(`Host ${host} -> ${res.status} (${ct})`);
}

async function fetchInvidiousAudioResponse(videoId, rangeHeader = '') {
  const headers = { 'User-Agent': BROWSER_UA };
  if (rangeHeader) headers.Range = rangeHeader;

  // Fast path: reuse cached stream URL for this videoId (subsequent chunks take ~200ms)
  const cached = invidiousStreamCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) {
    try {
      const fastRes = await fetch(cached.url, { headers, signal: AbortSignal.timeout(6000) });
      if (fastRes.ok || fastRes.status === 206) return fastRes;
      fastRes.body?.cancel().catch(() => {});
    } catch {
      invidiousStreamCache.delete(videoId);
    }
  }

  // Fast path 2: try last known working host directly first
  try {
    return await probeInvidiousHost(lastGoodInvidiousHost, videoId, headers);
  } catch {
    // Race all healthy hosts in parallel so we never stall sequentially
  }

  const hosts = await getInvidiousHosts();
  try {
    return await Promise.any(hosts.slice(0, 6).map((h) => probeInvidiousHost(h, videoId, headers)));
  } catch {
    throw new Error('Could not fetch audio stream from serverless mirrors');
  }
}

export async function hasYtDlp() {
  if (process.env.VERCEL) return false;
  if (ytDlpAvailablePromise) return ytDlpAvailablePromise;
  const check = execFileAsync('yt-dlp', ['--version'], { timeout: 10000 })
    .then(() => true)
    .catch(() => {
      ytDlpAvailablePromise = null;
      return false;
    });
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

export async function searchAlbums(query, limit = 8) {
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=album&limit=${limit}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.results || [])
      .filter((a) => a.collectionId && a.collectionName)
      .map((a) => ({
        id: String(a.collectionId),
        title: a.collectionName,
        artist: a.artistName || 'Unknown Artist',
        artwork: upgradeArtwork(a.artworkUrl100 || a.artworkUrl60 || ''),
        trackCount: a.trackCount || 0,
        year: a.releaseDate ? a.releaseDate.slice(0, 4) : ''
      }));
  } catch {
    return [];
  }
}

export async function searchArtists(query, limit = 6) {
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=musicArtist&limit=${limit}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.results || [])
      .filter((a) => a.artistId && a.artistName)
      .map((a) => ({
        id: String(a.artistId),
        name: a.artistName,
        genre: a.primaryGenreName || 'Music'
      }));
  } catch {
    return [];
  }
}

export async function getAlbumTracks(albumId) {
  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(albumId)}&entity=song`;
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
      id: String(albumId),
      title: albumInfo.collectionName || tracks[0]?.album || 'Album',
      artist: albumInfo.artistName || tracks[0]?.artist || 'Artist',
      artwork: upgradeArtwork(albumInfo.artworkUrl100 || tracks[0]?.artwork || ''),
      year: albumInfo.releaseDate ? albumInfo.releaseDate.slice(0, 4) : ''
    },
    tracks
  };
}

export async function getArtistTopTracks(artistId) {
  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(artistId)}&entity=song&limit=20`;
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
      id: String(artistId),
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

  // Primary: x8rr/music YouTube Music songs-only search
  try {
    const ytmResults = await searchYtm(clean, 20);
    if (ytmResults.length >= 2) return ytmResults;
  } catch {
    // Fall through to iTunes / yt-dlp
  }

  try {
    const itunesResults = await searchItunes(clean, 20);
    if (itunesResults.length >= 2) return itunesResults;
  } catch {
    // Fall through to yt-dlp
  }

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

async function resolveVideoIdForQuery(query) {
  try {
    const ytm = await searchYtm(query, 3);
    if (ytm[0]?.videoId) return ytm[0].videoId;
  } catch {
    // fallback
  }
  try {
    const yt = await searchYoutube(`${query} official audio`, 1);
    if (yt[0]?.videoId) return yt[0].videoId;
  } catch {
    // fallback
  }
  const scraped = await scrapeYoutubeVideoId(`${query} official audio`);
  if (scraped) return scraped;
  return '';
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
    let cleanId = videoId ? String(videoId).replace(/[^a-zA-Z0-9_-]/g, '') : '';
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

    const upstream = await fetchInvidiousAudioResponse(cleanId, req.headers.range || '');
    const rawName = artist && title ? `${artist} - ${title}` : title || query || cleanId;
    const safeBase = sanitizeFilename(rawName);
    const headers = {
      'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
      'Content-Disposition': `attachment; filename="${safeBase}.m4a"`,
      'X-Audio-Format': 'mp4',
      'X-Video-Id': cleanId,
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
