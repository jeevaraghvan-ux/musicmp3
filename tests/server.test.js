import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer } from '../server.js';

let server;
let baseUrl;

before(async () => {
  server = createAppServer();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('PulseWave API & Static Routes', () => {
  it('GET /api/health returns ok:true', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
  });

  it('GET / serves index.html', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /PulseWave/);
    assert.match(html, /GMSHELF ARCADE/);
  });

  it('GET /api/daily returns daily auto-updating charts', async () => {
    const res = await fetch(`${baseUrl}/api/daily`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.dayKey);
    assert.ok(data.lastUpdated);
    assert.ok(Array.isArray(data.topGlobal));
    assert.ok(data.topGlobal.length > 0, 'topGlobal should contain tracks');
    assert.ok(Array.isArray(data.dailyMix));
  });

  it('GET /api/search finds songs via x8rr/ytm MP3 search or fallback', async () => {
    const res = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent('Blinding Lights')}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.results));
    assert.ok(data.results.length > 0, 'search results should not be empty');
    assert.ok(data.results[0].title);
    assert.ok(data.results[0].artist);
  });

  it('GET /api/resolve returns playback mode and videoId', async () => {
    const res = await fetch(`${baseUrl}/api/resolve?q=${encodeURIComponent('The Weeknd Blinding Lights')}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.mode === 'mp3' || data.mode === 'yt-embed');
    assert.ok(data.videoId);
  });

  it('GET /api/download streams a tagged MP3 attachment when yt-dlp is present', async () => {
    const res = await fetch(
      `${baseUrl}/api/download?videoId=J7p4bzqLvCw&title=${encodeURIComponent('Blinding Lights')}&artist=${encodeURIComponent('The Weeknd')}&album=${encodeURIComponent('After Hours')}`
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.match(res.headers.get('content-disposition') || '', /The Weeknd - Blinding Lights\.mp3/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(buf.length > 10000, 'Downloaded MP3 should have audio payload');
    assert.equal(buf.subarray(0, 3).toString('ascii'), 'ID3');
  });

  it('Vercel api/index.js handler handles requests cleanly', async () => {
    const { default: vercelHandler } = await import('../api/index.js');
    assert.equal(typeof vercelHandler, 'function');
  });

  it('Vercel __route rewrite preserves /api/search + albums + artists and /api/ai/models', async () => {
    const searchRes = await fetch(`${baseUrl}/api/index.js?__route=/api/search&q=${encodeURIComponent('The Weeknd')}`);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assert.ok(Array.isArray(searchData.results) && searchData.results.length > 0);
    assert.ok(Array.isArray(searchData.albums));
    assert.ok(Array.isArray(searchData.artists));

    const modelsRes = await fetch(`${baseUrl}/api/index.js?__route=/api/ai/models`);
    assert.equal(modelsRes.status, 200);
    const modelsData = await modelsRes.json();
    assert.ok(Array.isArray(modelsData.models) && modelsData.models.length > 0);
  });

  it('Serves Scramjet, Stomp, Epoxy, libcurl, oneko, lame, and all frontend JS modules', async () => {
    for (const p of [
      '/js/app.js',
      '/js/chat.js',
      '/js/games.js',
      '/js/proxy.js',
      '/js/backgrounds.js',
      '/js/visualizer.js',
      '/sw-scramjet.js',
      '/vendor/lame/lame.min.js',
      '/vendor/lame/browser-id3-writer.min.js',
      '/vendor/stomp/controller.mjs',
      '/vendor/proxy/epoxy.mjs',
      '/vendor/proxy/libcurl.mjs',
      '/vendor/oneko/oneko.js'
    ]) {
      const res = await fetch(`${baseUrl}${p}`);
      assert.equal(res.status, 200, `${p} should return 200`);
    }
  });

  it('GET /api/download-info resolves direct CORS URLs under VERCEL=1', async () => {
    const prev = process.env.VERCEL;
    process.env.VERCEL = '1';
    try {
      const res = await fetch(
        `${baseUrl}/api/download-info?q=${encodeURIComponent('Don Toliver VOGUE')}&title=VOGUE`
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.mode, 'direct');
      assert.ok(data.videoId);
      assert.ok(Array.isArray(data.directUrls) && data.directUrls.length > 0);
    } finally {
      if (prev === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prev;
    }
  });

  it('GET /api/search finds brand-new albums like Don Toliver NITROUS', async () => {
    const res = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent('don toliver nitrous')}`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.albums) && data.albums.length > 0, 'albums should not be empty');
    assert.ok(
      data.albums.some((a) => a.title.toUpperCase().includes('NITROUS')),
      'NITROUS album should appear in search results'
    );
    const nitrous = data.albums.find((a) => a.title.toUpperCase().includes('NITROUS'));
    const albRes = await fetch(`${baseUrl}/api/music/album?id=${encodeURIComponent(nitrous.id)}`);
    assert.equal(albRes.status, 200);
    const albData = await albRes.json();
    assert.ok(Array.isArray(albData.tracks) && albData.tracks.length >= 10, 'NITROUS album should load tracks');
  });

  it('GET /api/games returns Gmshelf catalog', async () => {
    const res = await fetch(`${baseUrl}/api/games?limit=20`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.totalCatalog > 0, 'Gmshelf catalog should have games');
    assert.ok(Array.isArray(data.games));
    assert.ok(data.games.length > 0);
    assert.match(data.games[0].url, /^https:\/\/raw\.githack\.com\/gmshelf\//);
  });

  it('GET /api/ai/models returns Gemini models below Gemini 4 and supports Navy', async () => {
    const res = await fetch(`${baseUrl}/api/ai/models?provider=gemini`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.provider, 'gemini');
    assert.ok(Array.isArray(data.models));
    assert.ok(data.models.length > 0);
    assert.ok(data.models.some((m) => m.id === 'gemini-3.5-flash-lite'));
    assert.ok(!data.models.some((m) => /^gemini-(?:[4-9]|\d{2,})(?:\.|[-_]|$)/i.test(m.id)), 'Should exclude Gemini 4+ models');

    const navyRes = await fetch(`${baseUrl}/api/ai/models?provider=navy`);
    assert.equal(navyRes.status, 200);
    const navyData = await navyRes.json();
    assert.equal(navyData.provider, 'navy');
    assert.ok(Array.isArray(navyData.models) && navyData.models.length > 0);
  });

  it('POST /api/chat answers questions cleanly (including leading assistant greeting)', async () => {
    const res = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          { role: 'assistant', content: 'Welcome to PulseAI!' },
          { role: 'user', content: 'What is 12 * 12?' }
        ]
      })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(typeof data.reply === 'string' && data.reply.includes('144'));
  });
});
