const HIGH_SCORE_KEY = 'pulsewave_game_scores_v1';

const BUILTIN_CLASSICS = [
  {
    id: 'builtin-snake',
    name: 'Neon Snake',
    source: 'builtin',
    sourceLabel: 'Offline Classic',
    desc: 'Classic neon arcade snake. Eat glowing orbs and grow without hitting walls.',
    controls: 'Arrow Keys / WASD to steer',
    icon: '🐍'
  },
  {
    id: 'builtin-2048',
    name: '2048 Pulse',
    source: 'builtin',
    sourceLabel: 'Offline Classic',
    desc: 'Slide and merge matching neon tiles to reach 2048 and beyond.',
    controls: 'Arrow Keys / WASD to slide',
    icon: '🔢'
  },
  {
    id: 'builtin-tetris',
    name: 'Block Drop',
    source: 'builtin',
    sourceLabel: 'Offline Classic',
    desc: 'Fast falling-block puzzle with line clears, speed levels & hard drop.',
    controls: 'Left/Right move • Up rotate • Space drop',
    icon: '🧱'
  },
  {
    id: 'builtin-breaker',
    name: 'Brick Breaker',
    source: 'builtin',
    sourceLabel: 'Offline Classic',
    desc: 'Bounce the plasma ball with your paddle and smash every neon brick.',
    controls: 'Mouse or Left/Right arrows',
    icon: '💥'
  }
];

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function initGames({ showToast }) {
  const gridEl = document.getElementById('gmshelf-games-grid');
  const filtersEl = document.getElementById('arcade-filters');
  const searchInput = document.getElementById('gmshelf-search-input');
  const sectionTitle = document.getElementById('games-section-title');
  const sectionSub = document.getElementById('games-section-sub');

  const modal = document.getElementById('game-modal');
  const modalTitle = document.getElementById('game-modal-title');
  const modalControls = document.getElementById('game-modal-controls');
  const stageEl = document.getElementById('arcade-stage');
  const scoreEl = document.getElementById('game-score');
  const bestEl = document.getElementById('game-best');
  const scoreBox = document.getElementById('game-score-box');
  const bestBox = document.getElementById('game-best-box');
  const restartBtn = document.getElementById('btn-game-restart');
  const fullscreenBtn = document.getElementById('btn-game-fullscreen');
  const closeBtn = document.getElementById('btn-close-game');

  let activeSource = 'all';
  let searchTerm = '';
  let currentCleanup = null;
  let currentLaunchFn = null;
  let searchDebounce = null;
  let highScores = loadHighScores();
  let lastGames = [];

  function loadHighScores() {
    try {
      return JSON.parse(localStorage.getItem(HIGH_SCORE_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function saveHighScore(gameId, score) {
    const prev = highScores[gameId] || 0;
    if (score > prev) {
      highScores[gameId] = score;
      localStorage.setItem(HIGH_SCORE_KEY, JSON.stringify(highScores));
      bestEl.textContent = String(score);
    }
  }

  function setScore(gameId, score) {
    scoreEl.textContent = String(score);
    saveHighScore(gameId, score);
  }

  async function fetchAndRenderGames() {
    if (activeSource === 'builtin') {
      const q = searchTerm.trim().toLowerCase();
      const filtered = q
        ? BUILTIN_CLASSICS.filter((g) => g.name.toLowerCase().includes(q))
        : BUILTIN_CLASSICS;
      sectionTitle.textContent = '⚡ Offline Built-in Classics';
      sectionSub.textContent = `${filtered.length} instant games`;
      renderBuiltinGrid(filtered);
      return;
    }

    sectionSub.textContent = 'Loading Gmshelf catalog...';
    try {
      const url = `/api/games?source=${encodeURIComponent(activeSource)}&search=${encodeURIComponent(searchTerm)}&limit=120`;
      const res = await fetch(url);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to load Gmshelf games');

      lastGames = data.games || [];
      sectionTitle.textContent =
        activeSource === 'all'
          ? '🎮 Gmshelf Library'
          : `🎮 Gmshelf • ${activeSource.charAt(0).toUpperCase() + activeSource.slice(1)}`;
      sectionSub.textContent = `${data.filteredTotal} of ${data.totalCatalog} Gmshelf games`;
      renderGmshelfGrid(lastGames);
    } catch (err) {
      sectionSub.textContent = `Could not load online Gmshelf catalog (${err.message})`;
      renderBuiltinGrid(BUILTIN_CLASSICS);
    }
  }

  function renderBuiltinGrid(items) {
    gridEl.innerHTML = items
      .map(
        (g) => `
      <div class="game-card" data-builtin-id="${g.id}">
        <div class="game-card-top">
          <div class="game-badge-icon">${g.icon}</div>
          <span class="game-cat-pill">${escapeHtml(g.sourceLabel)}</span>
        </div>
        <h3>${escapeHtml(g.name)}</h3>
        <p>${escapeHtml(g.desc)}</p>
        <div class="game-card-foot">
          <span class="best-score-tag">Best: ${highScores[g.id] || 0}</span>
          <button class="btn-primary sm" data-play-builtin="${g.id}">▶ Play</button>
        </div>
      </div>`
      )
      .join('');
  }

  function renderGmshelfGrid(games) {
    if (!games.length) {
      gridEl.innerHTML = `<div class="muted">No Gmshelf games matched "${escapeHtml(searchTerm)}". Try another title!</div>`;
      return;
    }

    gridEl.innerHTML = games
      .map((g, idx) => {
        const initials = escapeHtml(g.name.slice(0, 2).toUpperCase());
        const coverHtml = g.cover
          ? `<img src="${escapeHtml(g.cover)}" alt="${escapeHtml(g.name)}" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='block';" /><span class="game-cover-fallback" style="display:none;">${initials}</span>`
          : `<span class="game-cover-fallback">${initials}</span>`;
        return `
        <div class="game-card" data-gm-idx="${idx}">
          <div class="game-cover-banner">
            ${coverHtml}
          </div>
          <div class="game-card-top">
            <h3 style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(g.name)}</h3>
            <span class="game-cat-pill">${escapeHtml(g.sourceLabel)}</span>
          </div>
          <div class="game-card-foot">
            <a class="mini-action-btn" href="${escapeHtml(g.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">↗ New Tab</a>
            <button class="btn-primary sm" data-play-gm="${idx}">▶ Play</button>
          </div>
        </div>`;
      })
      .join('');
  }

  function cleanupActiveGame() {
    if (typeof currentCleanup === 'function') {
      currentCleanup();
      currentCleanup = null;
    }
    stageEl.innerHTML = '';
  }

  function launchGmshelfGame(game) {
    cleanupActiveGame();
    modalTitle.textContent = game.name;
    modalControls.textContent = `Gmshelf (${game.sourceLabel}) • Playing in-app while music continues`;
    scoreBox.style.display = 'none';
    bestBox.style.display = 'none';

    const iframe = document.createElement('iframe');
    iframe.src = game.url;
    iframe.allow = 'autoplay; fullscreen; gamepad; pointer-lock';
    iframe.setAttribute('allowfullscreen', 'true');
    iframe.title = game.name;
    stageEl.appendChild(iframe);

    currentCleanup = () => {
      iframe.src = 'about:blank';
    };
    currentLaunchFn = () => launchGmshelfGame(game);
    modal.classList.add('open');
  }

  function launchBuiltinGame(gameId) {
    const meta = BUILTIN_CLASSICS.find((g) => g.id === gameId);
    if (!meta) return;
    cleanupActiveGame();
    modalTitle.textContent = meta.name;
    modalControls.textContent = meta.controls;
    scoreBox.style.display = 'block';
    bestBox.style.display = 'block';
    scoreEl.textContent = '0';
    bestEl.textContent = String(highScores[gameId] || 0);

    const launchers = {
      'builtin-snake': () => runSnake(stageEl, (s) => setScore(gameId, s)),
      'builtin-2048': () => run2048(stageEl, (s) => setScore(gameId, s)),
      'builtin-tetris': () => runTetris(stageEl, (s) => setScore(gameId, s)),
      'builtin-breaker': () => runBreaker(stageEl, (s) => setScore(gameId, s))
    };

    currentLaunchFn = () => launchBuiltinGame(gameId);
    currentCleanup = launchers[gameId]();
    modal.classList.add('open');
  }

  gridEl.addEventListener('click', (e) => {
    const gmBtn = e.target.closest('[data-play-gm]');
    const gmCard = e.target.closest('[data-gm-idx]');
    if (gmBtn || (gmCard && !e.target.closest('a'))) {
      const idx = Number((gmBtn || gmCard).dataset.playGm ?? (gmBtn || gmCard).dataset.gmIdx);
      const game = lastGames[idx];
      if (game) launchGmshelfGame(game);
      return;
    }

    const biBtn = e.target.closest('[data-play-builtin]');
    const biCard = e.target.closest('[data-builtin-id]');
    if (biBtn || biCard) {
      const id = (biBtn || biCard).dataset.playBuiltin || (biBtn || biCard).dataset.builtinId;
      launchBuiltinGame(id);
    }
  });

  filtersEl.addEventListener('click', (e) => {
    const pill = e.target.closest('[data-gsource]');
    if (!pill) return;
    activeSource = pill.dataset.gsource;
    filtersEl.querySelectorAll('.genre-pill').forEach((p) => p.classList.toggle('active', p === pill));
    fetchAndRenderGames();
  });

  searchInput.addEventListener('input', () => {
    searchTerm = searchInput.value;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(fetchAndRenderGames, 220);
  });

  restartBtn.addEventListener('click', () => {
    if (currentLaunchFn) currentLaunchFn();
  });

  fullscreenBtn.addEventListener('click', () => {
    const target = stageEl.querySelector('iframe, canvas') || stageEl;
    if (target.requestFullscreen) {
      target.requestFullscreen().catch(() => showToast('Fullscreen not supported here'));
    }
  });

  function closeModal() {
    cleanupActiveGame();
    modal.classList.remove('open');
  }

  closeBtn.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  fetchAndRenderGames();
}

/* ---------- Built-In Offline Classics (Zero Dependencies) ---------- */
function runSnake(stage, onScore) {
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 400;
  stage.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const grid = 20;
  const cells = 20;
  let snake = [{ x: 10, y: 10 }];
  let dir = { x: 1, y: 0 };
  let nextDir = { x: 1, y: 0 };
  let food = { x: 15, y: 10 };
  let score = 0;
  let over = false;

  const spawnFood = () => {
    food = { x: Math.floor(Math.random() * cells), y: Math.floor(Math.random() * cells) };
  };

  const onKey = (e) => {
    const k = e.key.toLowerCase();
    if ((k === 'arrowup' || k === 'w') && dir.y !== 1) nextDir = { x: 0, y: -1 };
    else if ((k === 'arrowdown' || k === 's') && dir.y !== -1) nextDir = { x: 0, y: 1 };
    else if ((k === 'arrowleft' || k === 'a') && dir.x !== 1) nextDir = { x: -1, y: 0 };
    else if ((k === 'arrowright' || k === 'd') && dir.x !== -1) nextDir = { x: 1, y: 0 };
  };
  window.addEventListener('keydown', onKey);

  const tick = setInterval(() => {
    if (over) return;
    dir = nextDir;
    const head = { x: snake[0].x + dir.x, y: snake[0].y + dir.y };
    if (
      head.x < 0 ||
      head.y < 0 ||
      head.x >= cells ||
      head.y >= cells ||
      snake.some((s) => s.x === head.x && s.y === head.y)
    ) {
      over = true;
      ctx.fillStyle = 'rgba(0,0,0,0.65)';
      ctx.fillRect(0, 0, 400, 400);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 24px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Game Over! Press Restart', 200, 205);
      return;
    }
    snake.unshift(head);
    if (head.x === food.x && head.y === food.y) {
      score += 10;
      onScore(score);
      spawnFood();
    } else {
      snake.pop();
    }

    ctx.fillStyle = '#090b12';
    ctx.fillRect(0, 0, 400, 400);
    ctx.fillStyle = '#ff4d8d';
    ctx.beginPath();
    ctx.arc(food.x * grid + 10, food.y * grid + 10, 7, 0, Math.PI * 2);
    ctx.fill();

    snake.forEach((seg, i) => {
      ctx.fillStyle = i === 0 ? '#00d4ff' : '#7c5cff';
      ctx.fillRect(seg.x * grid + 2, seg.y * grid + 2, grid - 4, grid - 4);
    });
  }, 105);

  return () => {
    clearInterval(tick);
    window.removeEventListener('keydown', onKey);
  };
}

function run2048(stage, onScore) {
  const boardEl = document.createElement('div');
  boardEl.style.cssText =
    'display:grid;grid-template-columns:repeat(4,78px);gap:10px;background:#141826;padding:12px;border-radius:14px;';
  stage.appendChild(boardEl);

  let grid = Array.from({ length: 4 }, () => Array(4).fill(0));
  let score = 0;

  const colors = {
    0: '#1d2236',
    2: '#2a3352',
    4: '#36416b',
    8: '#5a45c7',
    16: '#7c5cff',
    32: '#0099cc',
    64: '#00d4ff',
    128: '#ff4d8d',
    256: '#ff7a33',
    512: '#24e58b',
    1024: '#ffd166',
    2048: '#ffffff'
  };

  const addTile = () => {
    const empty = [];
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) if (!grid[r][c]) empty.push([r, c]);
    if (empty.length) {
      const [r, c] = empty[Math.floor(Math.random() * empty.length)];
      grid[r][c] = Math.random() < 0.9 ? 2 : 4;
    }
  };

  const draw = () => {
    boardEl.innerHTML = grid
      .flat()
      .map(
        (v) =>
          `<div style="width:78px;height:78px;border-radius:10px;display:grid;place-items:center;font-weight:800;font-size:${v >= 100 ? '1.35rem' : '1.6rem'};background:${colors[v] || '#ffd166'};color:${v >= 64 && v !== 128 ? '#090a0f' : '#fff'};">${v || ''}</div>`
      )
      .join('');
  };

  const slideLine = (line) => {
    const nums = line.filter(Boolean);
    const out = [];
    for (let i = 0; i < nums.length; i++) {
      if (nums[i] === nums[i + 1]) {
        const merged = nums[i] * 2;
        score += merged;
        out.push(merged);
        i++;
      } else {
        out.push(nums[i]);
      }
    }
    while (out.length < 4) out.push(0);
    return out;
  };

  const move = (dir) => {
    const prev = JSON.stringify(grid);
    if (dir === 'left' || dir === 'right') {
      grid = grid.map((row) => {
        const r = dir === 'right' ? [...row].reverse() : row;
        const s = slideLine(r);
        return dir === 'right' ? s.reverse() : s;
      });
    } else {
      for (let c = 0; c < 4; c++) {
        let col = [grid[0][c], grid[1][c], grid[2][c], grid[3][c]];
        if (dir === 'down') col.reverse();
        let s = slideLine(col);
        if (dir === 'down') s.reverse();
        for (let r = 0; r < 4; r++) grid[r][c] = s[r];
      }
    }
    if (JSON.stringify(grid) !== prev) {
      addTile();
      onScore(score);
      draw();
    }
  };

  const onKey = (e) => {
    const map = {
      ArrowLeft: 'left',
      a: 'left',
      ArrowRight: 'right',
      d: 'right',
      ArrowUp: 'up',
      w: 'up',
      ArrowDown: 'down',
      s: 'down'
    };
    const d = map[e.key];
    if (d) {
      e.preventDefault();
      move(d);
    }
  };
  window.addEventListener('keydown', onKey);

  addTile();
  addTile();
  draw();
  return () => window.removeEventListener('keydown', onKey);
}

function runTetris(stage, onScore) {
  const canvas = document.createElement('canvas');
  canvas.width = 240;
  canvas.height = 400;
  stage.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const cols = 10;
  const rows = 20;
  const size = 20;
  ctx.translate(20, 0);

  const shapes = [
    [[1, 1, 1, 1]],
    [[1, 1], [1, 1]],
    [[0, 1, 0], [1, 1, 1]],
    [[1, 0, 0], [1, 1, 1]],
    [[0, 0, 1], [1, 1, 1]],
    [[1, 1, 0], [0, 1, 1]],
    [[0, 1, 1], [1, 1, 0]]
  ];
  const palette = ['#00d4ff', '#ffd166', '#7c5cff', '#ff7a33', '#3b82f6', '#24e58b', '#ff4d8d'];
  const board = Array.from({ length: rows }, () => Array(cols).fill(0));
  let score = 0;
  let piece = null;
  let over = false;

  const spawn = () => {
    const idx = Math.floor(Math.random() * shapes.length);
    piece = { m: shapes[idx], c: palette[idx], x: 3, y: 0 };
    if (collide(piece.x, piece.y, piece.m)) over = true;
  };

  const collide = (px, py, m) => {
    for (let r = 0; r < m.length; r++) {
      for (let c = 0; c < m[r].length; c++) {
        if (!m[r][c]) continue;
        const nx = px + c;
        const ny = py + r;
        if (nx < 0 || nx >= cols || ny >= rows || (ny >= 0 && board[ny][nx])) return true;
      }
    }
    return false;
  };

  const merge = () => {
    piece.m.forEach((row, r) =>
      row.forEach((v, c) => {
        if (v && piece.y + r >= 0) board[piece.y + r][piece.x + c] = piece.c;
      })
    );
    let cleared = 0;
    for (let r = rows - 1; r >= 0; r--) {
      if (board[r].every(Boolean)) {
        board.splice(r, 1);
        board.unshift(Array(cols).fill(0));
        cleared++;
        r++;
      }
    }
    if (cleared) {
      score += cleared * 100;
      onScore(score);
    }
    spawn();
  };

  const rotate = (m) => m[0].map((_, i) => m.map((r) => r[i]).reverse());

  const draw = () => {
    ctx.fillStyle = '#090b12';
    ctx.fillRect(-20, 0, 240, 400);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.strokeRect(0, 0, cols * size, rows * size);
    board.forEach((row, r) =>
      row.forEach((col, c) => {
        if (col) {
          ctx.fillStyle = col;
          ctx.fillRect(c * size + 1, r * size + 1, size - 2, size - 2);
        }
      })
    );
    if (piece && !over) {
      ctx.fillStyle = piece.c;
      piece.m.forEach((row, r) =>
        row.forEach((v, c) => {
          if (v) ctx.fillRect((piece.x + c) * size + 1, (piece.y + r) * size + 1, size - 2, size - 2);
        })
      );
    }
    if (over) {
      ctx.fillStyle = 'rgba(0,0,0,0.65)';
      ctx.fillRect(0, 0, 200, 400);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 18px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Game Over!', 100, 200);
    }
  };

  const onKey = (e) => {
    if (over) return;
    if (e.key === 'ArrowLeft' && !collide(piece.x - 1, piece.y, piece.m)) piece.x--;
    else if (e.key === 'ArrowRight' && !collide(piece.x + 1, piece.y, piece.m)) piece.x++;
    else if (e.key === 'ArrowDown' && !collide(piece.x, piece.y + 1, piece.m)) piece.y++;
    else if (e.key === 'ArrowUp') {
      const rm = rotate(piece.m);
      if (!collide(piece.x, piece.y, rm)) piece.m = rm;
    } else if (e.code === 'Space') {
      e.preventDefault();
      while (!collide(piece.x, piece.y + 1, piece.m)) piece.y++;
      merge();
    }
    draw();
  };
  window.addEventListener('keydown', onKey);

  spawn();
  draw();
  const timer = setInterval(() => {
    if (over) return;
    if (!collide(piece.x, piece.y + 1, piece.m)) piece.y++;
    else merge();
    draw();
  }, 450);

  return () => {
    clearInterval(timer);
    window.removeEventListener('keydown', onKey);
  };
}

function runBreaker(stage, onScore) {
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 360;
  stage.appendChild(canvas);
  const ctx = canvas.getContext('2d');

  let paddleX = 200;
  const paddleW = 84;
  let ball = { x: 240, y: 310, dx: 3.4, dy: -3.4 };
  let score = 0;
  let running = true;
  let rafId = null;

  const bricks = [];
  const colors = ['#ff4d8d', '#7c5cff', '#00d4ff', '#24e58b'];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 8; c++) {
      bricks.push({ x: 18 + c * 56, y: 28 + r * 24, w: 48, h: 16, alive: true, color: colors[r] });
    }
  }

  const onMouse = (e) => {
    const rect = canvas.getBoundingClientRect();
    paddleX = Math.max(0, Math.min(480 - paddleW, e.clientX - rect.left - paddleW / 2));
  };
  canvas.addEventListener('mousemove', onMouse);

  const loop = () => {
    if (!running) return;
    ball.x += ball.dx;
    ball.y += ball.dy;

    if (ball.x < 7 || ball.x > 473) ball.dx *= -1;
    if (ball.y < 7) ball.dy *= -1;
    if (ball.y > 332 && ball.x >= paddleX && ball.x <= paddleX + paddleW && ball.dy > 0) {
      ball.dy *= -1;
      ball.dx = ((ball.x - (paddleX + paddleW / 2)) / (paddleW / 2)) * 4.5;
    }

    for (const b of bricks) {
      if (!b.alive) continue;
      if (ball.x > b.x && ball.x < b.x + b.w && ball.y > b.y && ball.y < b.y + b.h) {
        b.alive = false;
        ball.dy *= -1;
        score += 25;
        onScore(score);
        break;
      }
    }

    ctx.fillStyle = '#090b12';
    ctx.fillRect(0, 0, 480, 360);
    bricks.forEach((b) => {
      if (!b.alive) return;
      ctx.fillStyle = b.color;
      ctx.fillRect(b.x, b.y, b.w, b.h);
    });
    ctx.fillStyle = '#fff';
    ctx.fillRect(paddleX, 338, paddleW, 10);
    ctx.fillStyle = '#00d4ff';
    ctx.beginPath();
    ctx.arc(ball.x, ball.y, 7, 0, Math.PI * 2);
    ctx.fill();

    if (ball.y > 365) {
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 20px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Ball Lost! Press Restart', 240, 200);
      return;
    }
    rafId = requestAnimationFrame(loop);
  };
  rafId = requestAnimationFrame(loop);

  return () => {
    running = false;
    if (rafId) cancelAnimationFrame(rafId);
    canvas.removeEventListener('mousemove', onMouse);
  };
}
