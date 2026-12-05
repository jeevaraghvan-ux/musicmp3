import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from './storage.js';

const CACHE_FILE = getDataDir('gmshelf-cache.json');
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const GMSHELF_SOURCES = {
  seraph: {
    label: 'Seraph',
    catalog: 'https://raw.githubusercontent.com/gmshelf/seraph/main/seraph.json',
    playBase: 'https://raw.githack.com/gmshelf/seraph/main/',
    coverBase: 'https://raw.githubusercontent.com/gmshelf/seraph/main/covers/',
    coverExt: 'jpg'
  },
  truffled: {
    label: 'Truffled',
    catalog: 'https://raw.githubusercontent.com/gmshelf/truffled/main/truffled.json',
    playBase: 'https://raw.githack.com/gmshelf/truffled/main/',
    coverBase: 'https://raw.githubusercontent.com/gmshelf/truffled/main/covers/',
    coverExt: 'webp'
  },
  ugs: {
    label: 'UGS',
    catalog: 'https://raw.githubusercontent.com/gmshelf/ugs/main/ugs.json',
    playBase: 'https://raw.githack.com/gmshelf/ugs/main/',
    coverBase: '',
    coverExt: ''
  }
};

let memCache = null;
let inflightFetch = null;

function joinBase(raw, base) {
  if (!raw) return '';
  const value = String(raw).trim();
  if (/^https?:\/\//i.test(value)) return value;
  return base + encodeURI(value.replace(/^\/+/, ''));
}

function folderOf(rawPath) {
  const parts = String(rawPath || '').split('?')[0].split('/').filter(Boolean);
  return parts.length >= 3 ? parts[parts.length - 2] : '';
}

function isPlaceholder(img) {
  return !img || /placeholder/i.test(String(img));
}

function normalizeGmshelfItem(item, sourceKey, index) {
  if (!item || typeof item !== 'object') return null;
  const cfg = GMSHELF_SOURCES[sourceKey];
  const name = String(item.name || item.title || item.id || '').trim();
  if (!name) return null;

  const rawUrl = item.url || item.gameUrl || item.path || '';
  if (!rawUrl) return null;

  const rawImg = item.cover || item.img || item.image || item.thumbnail || '';
  let cover = '';
  if (!isPlaceholder(rawImg)) {
    cover = joinBase(rawImg, cfg.playBase);
  } else if (cfg.coverBase) {
    const folder = folderOf(rawUrl);
    if (folder) {
      cover = `${cfg.coverBase}${encodeURIComponent(folder)}.${cfg.coverExt}`;
    }
  }

  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  return {
    id: `${sourceKey}-${slug || index}`,
    name,
    source: sourceKey,
    sourceLabel: cfg.label,
    url: joinBase(rawUrl, cfg.playBase),
    cover
  };
}

async function fetchSourceCatalog(sourceKey) {
  const cfg = GMSHELF_SOURCES[sourceKey];
  const res = await fetch(cfg.catalog, {
    headers: { 'User-Agent': 'PulseWave-Gmshelf/1.0' },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`Gmshelf ${sourceKey} failed (${res.status})`);
  const raw = JSON.parse(await res.text());
  const list = Array.isArray(raw) ? raw : raw.games || raw.items || [];
  return list
    .map((item, idx) => normalizeGmshelfItem(item, sourceKey, idx))
    .filter(Boolean);
}

async function loadFromDisk() {
  try {
    const parsed = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
    if (parsed?.updatedAt && Date.now() - parsed.updatedAt < CACHE_TTL_MS && Array.isArray(parsed.games)) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function getGmshelfCatalog(force = false) {
  if (!force && memCache && Date.now() - memCache.updatedAt < CACHE_TTL_MS) {
    return memCache;
  }

  if (!force && !memCache) {
    const disk = await loadFromDisk();
    if (disk) {
      memCache = disk;
      return disk;
    }
  }

  if (inflightFetch) return inflightFetch;

  inflightFetch = (async () => {
    const results = await Promise.allSettled([
      fetchSourceCatalog('seraph'),
      fetchSourceCatalog('truffled'),
      fetchSourceCatalog('ugs')
    ]);

    const combined = [];
    const counts = { seraph: 0, truffled: 0, ugs: 0 };
    const seenNames = new Set();

    const keys = ['seraph', 'truffled', 'ugs'];
    keys.forEach((key, idx) => {
      const r = results[idx];
      if (r.status === 'fulfilled') {
        counts[key] = r.value.length;
        for (const g of r.value) {
          const normKey = `${key}:${g.name.toLowerCase()}`;
          if (!seenNames.has(normKey)) {
            seenNames.add(normKey);
            combined.push(g);
          }
        }
      }
    });

    const payload = {
      updatedAt: Date.now(),
      total: combined.length,
      counts,
      games: combined
    };

    if (combined.length > 0) {
      memCache = payload;
      try {
        await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
        await fs.writeFile(CACHE_FILE, JSON.stringify(payload), 'utf8');
      } catch {
        // Ignore cache write errors on serverless
      }
    }

    return memCache || payload;
  })();

  try {
    return await inflightFetch;
  } finally {
    inflightFetch = null;
  }
}

export async function queryGmshelfGames({ source = 'all', search = '', limit = 120 } = {}) {
  const catalog = await getGmshelfCatalog(false);
  let games = catalog.games || [];

  if (source && source !== 'all') {
    games = games.filter((g) => g.source === source);
  }

  const q = String(search || '').trim().toLowerCase();
  if (q) {
    games = games.filter((g) => g.name.toLowerCase().includes(q));
  }

  const max = Math.min(Math.max(1, Number(limit) || 120), 500);
  return {
    totalCatalog: catalog.total,
    counts: catalog.counts,
    filteredTotal: games.length,
    games: games.slice(0, max)
  };
}
