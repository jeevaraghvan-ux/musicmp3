import fs from 'node:fs/promises';
import path from 'node:path';

async function copyFile(src, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(src, dest);
}

async function copyDirFiltered(srcDir, destDir, predicate) {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!predicate(entry.name, entry)) continue;
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirFiltered(src, dest, predicate);
    } else {
      await fs.copyFile(src, dest);
    }
  }
}

async function main() {
  // 1. Scramjet core + WASM
  await copyFile(
    'node_modules/@mercuryworkshop/scramjet/dist/scramjet.js',
    'public/vendor/scramjet/scramjet.js'
  );
  await copyFile(
    'node_modules/@mercuryworkshop/scramjet/dist/scramjet.wasm',
    'public/vendor/scramjet/scramjet.wasm'
  );

  // 2. Scramjet Controller + SW + Inject
  for (const f of ['controller.api.js', 'controller.inject.js', 'controller.sw.js']) {
    await copyFile(
      `node_modules/@mercuryworkshop/scramjet-controller/dist/${f}`,
      `public/vendor/controller/${f}`
    );
  }

  // 3. Stomp (PowerMouse) dist without source maps / types
  await copyDirFiltered(
    'node_modules/@sysce/stomp/dist',
    'public/vendor/stomp',
    (name) => !name.endsWith('.map') && name !== 'types'
  );

  // 4. Proxy transports (bare-mux, epoxy, libcurl)
  await copyFile(
    'node_modules/@mercuryworkshop/epoxy-transport/dist/index.mjs',
    'public/vendor/proxy/epoxy.mjs'
  );
  await copyFile(
    'node_modules/@mercuryworkshop/libcurl-transport/dist/index.mjs',
    'public/vendor/proxy/libcurl.mjs'
  );
  await copyFile(
    'node_modules/@mercuryworkshop/bare-mux/dist/index.mjs',
    'public/vendor/proxy/bare-mux.mjs'
  );
  await copyFile(
    'node_modules/@mercuryworkshop/bare-mux/dist/worker.js',
    'public/vendor/proxy/bare-mux-worker.js'
  );

  // 5. Fetch oneko.js & oneko.gif (MIT, adryd325/oneko.js)
  const onekoDir = 'public/vendor/oneko';
  await fs.mkdir(onekoDir, { recursive: true });
  const onekoJsRes = await fetch('https://raw.githubusercontent.com/adryd325/oneko.js/main/oneko.js');
  if (onekoJsRes.ok) {
    let js = await onekoJsRes.text();
    // Allow external toggle + point directly to /vendor/oneko/oneko.gif
    js = js.replace(/\.\/oneko\.gif/g, '/vendor/oneko/oneko.gif');
    await fs.writeFile(path.join(onekoDir, 'oneko.js'), js, 'utf8');
  }
  const onekoGifRes = await fetch('https://raw.githubusercontent.com/adryd325/oneko.js/main/oneko.gif');
  if (onekoGifRes.ok) {
    const buf = Buffer.from(await onekoGifRes.arrayBuffer());
    await fs.writeFile(path.join(onekoDir, 'oneko.gif'), buf);
  }

  console.log('Synced vendor assets into public/vendor/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
