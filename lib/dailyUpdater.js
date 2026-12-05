import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeRssEntry, searchItunes } from './music.js';
import { getDataDir } from './storage.js';

const DATA_DIR = getDataDir();
const CHARTS_FILE = path.join(DATA_DIR, 'daily-charts.json');
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const GENRE_FEEDS = [
  { key: 'pop', label: 'Pop Hits', url: 'https://itunes.apple.com/us/rss/topsongs/limit=16/genre=14/json' },
  { key: 'hiphop', label: 'Hip-Hop & Rap', url: 'https://itunes.apple.com/us/rss/topsongs/limit=16/genre=18/json' },
  { key: 'rnb', label: 'R&B & Soul', url: 'https://itunes.apple.com/us/rss/topsongs/limit=16/genre=15/json' },
  { key: 'electronic', label: 'Electronic & Dance', url: 'https://itunes.apple.com/us/rss/topsongs/limit=16/genre=7/json' },
  { key: 'rock', label: 'Rock & Alt', url: 'https://itunes.apple.com/us/rss/topsongs/limit=16/genre=21/json' }
];

const LOFI_QUERIES = [
  'lofi hip hop chill beats',
  'synthwave chillwave night drive',
  'ambient focus study beats',
  'indie chill acoustic'
];

let cachedCharts = null;
let refreshPromise = null;
let schedulerTimer = null;

function getLocalDayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getNextMidnightIso(date = new Date()) {
  const next = new Date(date);
  next.setHours(24, 0, 5, 0);
  return next.toISOString();
}

async function fetchRssFeed(url, genreLabel) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'PulseWave/1.0' },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`RSS fetch failed (${res.status})`);
  const data = await res.json();
  const rawEntries = data?.feed?.entry;
  const list = Array.isArray(rawEntries) ? rawEntries : rawEntries ? [rawEntries] : [];
  return list.map((e) => normalizeRssEntry(e, genreLabel));
}

async function fetchTopAlbums(limit = 18) {
  const [itRes, dzRes] = await Promise.allSettled([
    fetch(`https://itunes.apple.com/us/rss/topalbums/limit=${limit}/json`, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(8000)
    }).then((r) => (r.ok ? r.json() : {})),
    fetch(`https://api.deezer.com/chart/0/albums?limit=10`, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(6000)
    }).then((r) => (r.ok ? r.json() : {}))
  ]);

  const combined = [];
  const seen = new Set();

  if (itRes.status === 'fulfilled') {
    const raw = itRes.value?.feed?.entry;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const e of list) {
      const title = e?.['im:name']?.label || 'Unknown Album';
      const artist = e?.['im:artist']?.label || 'Unknown Artist';
      const key = `${title.toLowerCase()}::${artist.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const imgs = e['im:image'] || [];
      const rawArt = imgs[imgs.length - 1]?.label || imgs[0]?.label || '';
      const artwork = rawArt
        .replace(/\/\d+x\d+bb\.(jpg|png|webp)/i, '/600x600bb.$1')
        .replace(/\/\d+x\d+-\d+\.(jpg|png|webp)/i, '/600x600bb.$1');
      combined.push({
        id: String(e?.id?.attributes?.['im:id'] || ''),
        title,
        artist,
        artwork,
        year: String(e?.['im:releaseDate']?.label || '').slice(0, 4) || String(new Date().getFullYear())
      });
    }
  }

  if (dzRes.status === 'fulfilled') {
    for (const a of dzRes.value?.data || []) {
      if (!a.id || !a.title) continue;
      const artist = a.artist?.name || 'Unknown Artist';
      const key = `${a.title.toLowerCase()}::${artist.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({
        id: `dz:${a.id}`,
        title: a.title,
        artist,
        artwork: a.cover_big || a.cover_medium || '',
        year: String(new Date().getFullYear())
      });
    }
  }

  return combined.slice(0, 22);
}

async function enrichTracksWithLookup(tracks) {
  const ids = tracks
    .map((t) => String(t.id || '').replace(/^itunes:/, ''))
    .filter((id) => /^\d+$/.test(id))
    .slice(0, 25);
  if (!ids.length) return tracks;

  try {
    const res = await fetch(`https://itunes.apple.com/lookup?id=${ids.join(',')}`, {
      headers: { 'User-Agent': 'PulseWave/1.0' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return tracks;
    const data = await res.json();
    const byId = new Map();
    for (const item of data.results || []) {
      if (item.trackId) byId.set(String(item.trackId), item);
    }
    return tracks.map((t) => {
      const rawId = String(t.id || '').replace(/^itunes:/, '');
      const hit = byId.get(rawId);
      if (!hit) return t;
      return {
        ...t,
        durationMs: hit.trackTimeMillis || t.durationMs || 0,
        explicit: hit.trackExplicitness === 'explicit'
      };
    });
  } catch {
    return tracks;
  }
}

function isChartStale(charts) {
  if (!charts || !charts.lastUpdated || !charts.dayKey) return true;
  if (charts.dayKey !== getLocalDayKey()) return true;
  const age = Date.now() - new Date(charts.lastUpdated).getTime();
  return Number.isNaN(age) || age > ONE_DAY_MS;
}

export async function readSavedCharts() {
  try {
    const raw = await fs.readFile(CHARTS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function refreshDailyCharts() {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const now = new Date();
    const dayOfYear = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / ONE_DAY_MS);
    const lofiQuery = LOFI_QUERIES[dayOfYear % LOFI_QUERIES.length];

    const [topRes, albumsRes, lofiRes, ...genreResults] = await Promise.allSettled([
      fetchRssFeed('https://itunes.apple.com/us/rss/topsongs/limit=24/json', 'Top Global'),
      fetchTopAlbums(18),
      searchItunes(lofiQuery, 12),
      ...GENRE_FEEDS.map((g) => fetchRssFeed(g.url, g.label))
    ]);

    const rawTopGlobal = topRes.status === 'fulfilled' ? topRes.value : [];
    const topGlobal = await enrichTracksWithLookup(rawTopGlobal);
    const newReleases = albumsRes.status === 'fulfilled' ? albumsRes.value : [];
    const lofiTracks = lofiRes.status === 'fulfilled' ? lofiRes.value : [];

    const genres = {};
    GENRE_FEEDS.forEach((g, idx) => {
      const r = genreResults[idx];
      genres[g.key] = {
        label: g.label,
        tracks: r.status === 'fulfilled' ? r.value : []
      };
    });
    genres.lofi = {
      label: 'Lo-Fi & Focus',
      tracks: lofiTracks
    };

    // Build a deterministic-for-today blended Daily Mix
    const dailyMix = [];
    const seen = new Set();
    const pool = [
      ...topGlobal.slice(0, 8),
      ...(genres.pop?.tracks || []).slice(0, 4),
      ...(genres.hiphop?.tracks || []).slice(0, 4),
      ...(genres.electronic?.tracks || []).slice(0, 4),
      ...lofiTracks.slice(0, 4)
    ];
    for (const track of pool) {
      if (!seen.has(track.id)) {
        seen.add(track.id);
        dailyMix.push(track);
      }
    }

    const payload = {
      dayKey: getLocalDayKey(now),
      dateLabel: now.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      }),
      lastUpdated: now.toISOString(),
      nextUpdateAt: getNextMidnightIso(now),
      newReleases,
      topGlobal,
      dailyMix,
      genres
    };

    // Only overwrite if we actually fetched tracks
    if (topGlobal.length > 0 || dailyMix.length > 0) {
      try {
        await fs.mkdir(DATA_DIR, { recursive: true });
        await fs.writeFile(CHARTS_FILE, JSON.stringify(payload, null, 2), 'utf8');
      } catch {
        // Ignore read-only filesystem errors
      }
      cachedCharts = payload;
      return payload;
    }

    if (cachedCharts) return cachedCharts;
    return payload;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function getDailyCharts() {
  if (!cachedCharts) {
    cachedCharts = await readSavedCharts();
  }

  if (isChartStale(cachedCharts)) {
    // If we already have stale data, serve it immediately and update in background
    if (cachedCharts && cachedCharts.topGlobal?.length) {
      refreshDailyCharts().catch(() => {});
      return { ...cachedCharts, refreshing: true };
    }
    return refreshDailyCharts();
  }

  return cachedCharts;
}

export function startDailyScheduler() {
  if (schedulerTimer) return;

  // Trigger initial check on boot
  getDailyCharts().catch(() => {});

  // Check every 30 minutes if day rolled over or 24h elapsed
  schedulerTimer = setInterval(() => {
    if (isChartStale(cachedCharts)) {
      refreshDailyCharts().catch(() => {});
    }
  }, 30 * 60 * 1000);
  schedulerTimer.unref();
}
