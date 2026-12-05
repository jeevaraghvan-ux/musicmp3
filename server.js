import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  searchMusic,
  searchAlbums,
  searchArtists,
  getAlbumTracks,
  getArtistTopTracks,
  proxyAudioStream,
  downloadTaggedMp3,
  getDownloadInfo,
  fetchLyrics,
  resolvePlayback
} from './lib/music.js';
import { getDailyCharts, refreshDailyCharts, startDailyScheduler } from './lib/dailyUpdater.js';
import { generateChatReply, getAiModels, hasServerAiKey } from './lib/ai.js';
import { queryGmshelfGames } from './lib/games.js';
import { getDataDir } from './lib/storage.js';
import { server as wisp } from '@mercuryworkshop/wisp-js/server';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadLocalEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!existsSync(envPath)) return;
  try {
    const raw = readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore malformed .env
  }
}
loadLocalEnvFile();
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = getDataDir();
const LIBRARY_FILE = path.join(DATA_DIR, 'user-library.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.dat': 'application/octet-stream',
  '.gz': 'application/gzip',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return req.body ? JSON.parse(req.body) : {};
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function readUserLibrary() {
  try {
    const raw = await fs.readFile(LIBRARY_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { liked: [], playlists: [], recent: [], highScores: {} };
  }
}

async function writeUserLibrary(payload) {
  const safe = {
    liked: Array.isArray(payload.liked) ? payload.liked.slice(0, 500) : [],
    playlists: Array.isArray(payload.playlists) ? payload.playlists.slice(0, 100) : [],
    recent: Array.isArray(payload.recent) ? payload.recent.slice(0, 50) : [],
    highScores: payload.highScores && typeof payload.highScores === 'object' ? payload.highScores : {}
  };
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(LIBRARY_FILE, JSON.stringify(safe, null, 2), 'utf8');
  } catch {
    // Ignore read-only filesystem errors
  }
  return safe;
}

async function serveStatic(res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const normalized = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, normalized);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) throw new Error('Not a file');
    const ext = path.extname(fullPath).toLowerCase();
    const content = await fs.readFile(fullPath);
    const noCache = ext === '.html' || ext === '.js' || ext === '.css';
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': noCache ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600'
    };
    if (pathname.endsWith('sw-scramjet.js') || pathname.includes('/vendor/stomp/') || pathname.includes('/vendor/controller/')) {
      headers['Service-Worker-Allowed'] = '/';
    }
    res.writeHead(200, headers);
    res.end(content);
  } catch {
    // SPA fallback for top-level routes
    try {
      const indexHtml = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
    } catch {
      res.writeHead(404);
      res.end('Not Found');
    }
  }
}

export async function handleRequest(req, res) {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const routeOverride = urlObj.searchParams.get('__route');
  if (routeOverride) {
    urlObj.searchParams.delete('__route');
    urlObj.pathname = routeOverride.startsWith('/') ? routeOverride : `/${routeOverride}`;
  }
  const { pathname, searchParams } = urlObj;

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, vercel: Boolean(process.env.VERCEL), time: new Date().toISOString() });
    }

    if (pathname === '/api/daily' && req.method === 'GET') {
      const charts = await getDailyCharts();
      return sendJson(res, 200, charts);
    }

    if (pathname === '/api/daily/refresh' && req.method === 'POST') {
      const charts = await refreshDailyCharts();
      return sendJson(res, 200, charts);
    }

    if (pathname === '/api/search' && req.method === 'GET') {
      const q = searchParams.get('q') || '';
      const mode = searchParams.get('mode') || 'smart';
      if (!q.trim()) {
        return sendJson(res, 200, { query: q, results: [], albums: [], artists: [] });
      }
      const [results, albums, artists] = await Promise.all([
        searchMusic(q, mode),
        mode === 'smart' ? searchAlbums(q, 8) : Promise.resolve([]),
        mode === 'smart' ? searchArtists(q, 6) : Promise.resolve([])
      ]);
      return sendJson(res, 200, { query: q, mode, results, albums, artists });
    }

    if (pathname === '/api/music/album' && req.method === 'GET') {
      const id = searchParams.get('id') || '';
      if (!id) return sendJson(res, 400, { error: 'Missing album id' });
      const data = await getAlbumTracks(id);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/music/artist' && req.method === 'GET') {
      const id = searchParams.get('id') || '';
      if (!id) return sendJson(res, 400, { error: 'Missing artist id' });
      const data = await getArtistTopTracks(id);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/resolve' && req.method === 'GET') {
      const videoId = searchParams.get('videoId') || '';
      const query = searchParams.get('q') || '';
      const resolved = await resolvePlayback({ videoId, query });
      return sendJson(res, 200, resolved);
    }

    if (pathname === '/api/stream' && req.method === 'GET') {
      return await proxyAudioStream(req, res, searchParams);
    }

    if (pathname === '/api/download' && req.method === 'GET') {
      return await downloadTaggedMp3(req, res, searchParams);
    }

    if (pathname === '/api/download-info' && req.method === 'GET') {
      const info = await getDownloadInfo({
        videoId: searchParams.get('videoId') || '',
        query: searchParams.get('q') || '',
        title: searchParams.get('title') || ''
      });
      return sendJson(res, 200, info);
    }

    if (pathname === '/api/lyrics' && req.method === 'GET') {
      const artist = searchParams.get('artist') || '';
      const title = searchParams.get('title') || '';
      const lyrics = await fetchLyrics(artist, title);
      return sendJson(res, 200, lyrics);
    }

    if (pathname === '/api/ai/models' && req.method === 'GET') {
      const provider = (searchParams.get('provider') || 'gemini').toLowerCase();
      const customKey = String(req.headers['x-ai-key'] || '').trim();
      const models = await getAiModels({ provider, apiKey: customKey });
      const keyStatus = hasServerAiKey();
      return sendJson(res, 200, {
        provider,
        models,
        hasEnvKey: provider === 'navy' ? keyStatus.navy : keyStatus.gemini,
        hasGeminiKey: keyStatus.gemini,
        hasNavyKey: keyStatus.navy
      });
    }

    if (pathname === '/api/games' && req.method === 'GET') {
      const source = searchParams.get('source') || 'all';
      const search = searchParams.get('search') || '';
      const limit = searchParams.get('limit') || '120';
      const data = await queryGmshelfGames({ source, search, limit });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await generateChatReply({
        messages: body.messages,
        config: body.config || {}
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/library' && req.method === 'GET') {
      const lib = await readUserLibrary();
      return sendJson(res, 200, lib);
    }

    if (pathname === '/api/library' && req.method === 'PUT') {
      const body = await readJsonBody(req, 4 * 1024 * 1024);
      const saved = await writeUserLibrary(body);
      return sendJson(res, 200, saved);
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'API endpoint not found' });
    }

    return await serveStatic(res, pathname);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || 'Internal server error' });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

export function createAppServer() {
  const srv = http.createServer(handleRequest);
  wisp.options.allow_private_ips = true;
  wisp.options.allow_loopback_ips = true;
  srv.on('upgrade', (req, socket, head) => {
    if (req.url && req.url.startsWith('/wisp/')) {
      wisp.routeRequest(req, socket, head);
    } else {
      socket.destroy();
    }
  });
  return srv;
}

export default handleRequest;

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file present
  }
  const port = Number(process.env.PORT) || 3000;
  const server = createAppServer();

  startDailyScheduler();

  server.listen(port, '127.0.0.1', () => {
    console.log(`\n  PulseWave Music + Arcade + AI running at http://localhost:${port}\n`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const fallbackPort = port + 1;
      console.log(`Port ${port} busy, trying ${fallbackPort}...`);
      server.listen(fallbackPort, '127.0.0.1', () => {
        console.log(`\n  PulseWave Music + Arcade + AI running at http://localhost:${fallbackPort}\n`);
      });
    } else {
      console.error(err);
      process.exit(1);
    }
  });
}
