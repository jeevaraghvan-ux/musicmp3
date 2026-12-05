// React Bits-inspired WebGL backgrounds powered by OGL (https://github.com/oframe/ogl)
const BG_STORAGE_KEY = 'pulsewave_bg_preset_v1';

const VERTEX_SHADER = `
attribute vec2 uv;
attribute vec2 position;
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position, 0.0, 1.0);
}
`;

const AURORA_FRAGMENT = `
precision highp float;
uniform float uTime;
uniform vec2 uResolution;
varying vec2 vUv;

void main() {
  vec2 uv = vUv;
  float t = uTime * 0.25;
  float wave1 = sin(uv.x * 3.5 + t) * 0.14 + cos(uv.x * 1.8 - t * 0.7) * 0.1;
  float wave2 = cos(uv.x * 2.8 - t * 1.1) * 0.12 + sin(uv.x * 4.5 + t * 0.5) * 0.07;

  float band1 = exp(-abs(uv.y - (0.72 + wave1)) * 6.0);
  float band2 = exp(-abs(uv.y - (0.58 + wave2)) * 5.2);

  vec3 c1 = vec3(0.0, 0.83, 1.0);   // cyan
  vec3 c2 = vec3(0.49, 0.36, 1.0);  // violet
  vec3 c3 = vec3(1.0, 0.30, 0.55);  // magenta

  vec3 col = vec3(0.035, 0.039, 0.059);
  col += mix(c1, c2, uv.x) * band1 * 0.34;
  col += mix(c2, c3, 1.0 - uv.x) * band2 * 0.26;
  gl_FragColor = vec4(col, 1.0);
}
`;

const SILK_FRAGMENT = `
precision highp float;
uniform float uTime;
uniform vec2 uResolution;
varying vec2 vUv;

void main() {
  vec2 uv = vUv * 2.0 - 1.0;
  float t = uTime * 0.35;
  for (float i = 1.0; i < 4.0; i++) {
    uv.x += 0.32 / i * sin(i * 2.4 * uv.y + t);
    uv.y += 0.32 / i * cos(i * 2.4 * uv.x + t * 0.8);
  }
  float glow = 0.5 + 0.5 * sin(uv.x + uv.y);
  vec3 base = vec3(0.035, 0.04, 0.065);
  vec3 accent = mix(vec3(0.38, 0.22, 0.85), vec3(0.0, 0.72, 0.92), glow);
  vec3 col = base + accent * (0.14 + 0.14 * glow);
  gl_FragColor = vec4(col, 1.0);
}
`;

const PARTICLES_FRAGMENT = `
precision highp float;
uniform float uTime;
uniform vec2 uResolution;
varying vec2 vUv;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

void main() {
  vec2 uv = vUv * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
  vec3 col = vec3(0.035, 0.039, 0.06);

  for (int layer = 0; layer < 2; layer++) {
    float scale = layer == 0 ? 14.0 : 24.0;
    float speed = layer == 0 ? 0.05 : 0.09;
    vec2 gridUv = uv * scale + vec2(uTime * speed, uTime * speed * 0.6);
    vec2 id = floor(gridUv);
    vec2 f = fract(gridUv) - 0.5;
    float rnd = hash(id + float(layer) * 31.0);
    if (rnd > 0.78) {
      vec2 offset = vec2(hash(id + 1.3) - 0.5, hash(id + 7.9) - 0.5) * 0.55;
      float d = length(f - offset);
      float star = smoothstep(0.11, 0.01, d);
      vec3 tint = rnd > 0.9 ? vec3(0.0, 0.83, 1.0) : vec3(0.55, 0.42, 1.0);
      col += tint * star * 0.48;
    }
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

export function initBackgrounds() {
  const canvas = document.getElementById('webgl-bg-canvas');
  const selectEl = document.getElementById('bg-preset-select');
  if (!canvas) return;

  let preset = localStorage.getItem(BG_STORAGE_KEY) || 'aurora';
  if (selectEl) selectEl.value = preset;

  let rafId = null;
  let cleanup = null;

  async function mountPreset(name) {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (cleanup) {
      cleanup();
      cleanup = null;
    }

    if (name === 'off') {
      canvas.style.display = 'none';
      return;
    }

    canvas.style.display = 'block';
    const fragment =
      name === 'silk' ? SILK_FRAGMENT : name === 'particles' ? PARTICLES_FRAGMENT : AURORA_FRAGMENT;

    try {
      const { Renderer, Program, Mesh, Triangle } = await import(
        'https://cdn.jsdelivr.net/npm/ogl@1.0.11/src/index.mjs'
      );

      // Keep DPR capped at 1.25 for zero-lag performance on high-DPI displays
      const renderer = new Renderer({
        canvas,
        alpha: false,
        dpr: Math.min(window.devicePixelRatio || 1, 1.25),
        antialias: false
      });
      const gl = renderer.gl;
      const geometry = new Triangle(gl);
      const program = new Program(gl, {
        vertex: VERTEX_SHADER,
        fragment,
        uniforms: {
          uTime: { value: 0 },
          uResolution: { value: [window.innerWidth, window.innerHeight] }
        }
      });
      const mesh = new Mesh(gl, { geometry, program });

      const onResize = () => {
        renderer.setSize(window.innerWidth, window.innerHeight);
        program.uniforms.uResolution.value = [window.innerWidth, window.innerHeight];
      };
      onResize();
      window.addEventListener('resize', onResize);

      let lastTick = 0;
      const loop = (t) => {
        rafId = requestAnimationFrame(loop);
        // Cap background shader at ~30fps so audio/games/scrolling stay silky 60fps
        if (t - lastTick < 32) return;
        lastTick = t;
        program.uniforms.uTime.value = t * 0.001;
        renderer.render({ scene: mesh });
      };
      rafId = requestAnimationFrame(loop);

      cleanup = () => {
        window.removeEventListener('resize', onResize);
      };
    } catch {
      // Graceful fallback to CSS gradient if WebGL/CDN unavailable
      canvas.style.display = 'none';
    }
  }

  selectEl?.addEventListener('change', () => {
    preset = selectEl.value;
    localStorage.setItem(BG_STORAGE_KEY, preset);
    mountPreset(preset);
  });

  mountPreset(preset);
}
