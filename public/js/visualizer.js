export class MiniVisualizer {
  constructor(canvas, audioEl) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.audioEl = audioEl;
    this.audioCtx = null;
    this.analyser = null;
    this.dataArray = null;
    this.rafId = null;
    this.running = false;
    this.barCount = 24;
    this.drawIdle();
  }

  ensureContext() {
    if (this.analyser || !this.audioEl) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaElementSource(this.audioEl);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 64;
      this.analyser.smoothingTimeConstant = 0.78;
      source.connect(this.analyser);
      this.analyser.connect(this.audioCtx.destination);
      this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
    } catch {
      // Fallback safely if AudioContext fails
      this.analyser = null;
    }
  }

  start() {
    if (!this.ctx) return;
    this.ensureContext();
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    if (this.running) return;
    this.running = true;
    const render = () => {
      if (!this.running) return;
      this.drawFrame();
      this.rafId = requestAnimationFrame(render);
    };
    this.rafId = requestAnimationFrame(render);
  }

  stop() {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.drawIdle();
  }

  drawIdle() {
    if (!this.ctx || !this.canvas) return;
    const { width, height } = this.canvas;
    this.ctx.clearRect(0, 0, width, height);
    const barW = 3;
    const gap = (width - this.barCount * barW) / (this.barCount - 1);
    this.ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    for (let i = 0; i < this.barCount; i++) {
      const x = i * (barW + gap);
      this.ctx.fillRect(x, height - 4, barW, 4);
    }
  }

  drawFrame() {
    if (!this.ctx || !this.canvas) return;
    const { width, height } = this.canvas;
    this.ctx.clearRect(0, 0, width, height);

    const grad = this.ctx.createLinearGradient(0, 0, width, 0);
    grad.addColorStop(0, '#00d4ff');
    grad.addColorStop(0.55, '#7c5cff');
    grad.addColorStop(1, '#ff4d8d');
    this.ctx.fillStyle = grad;

    if (this.analyser && this.dataArray) {
      this.analyser.getByteFrequencyData(this.dataArray);
    }

    const barW = 3;
    const gap = (width - this.barCount * barW) / (this.barCount - 1);
    const t = performance.now() * 0.005;

    for (let i = 0; i < this.barCount; i++) {
      let norm = 0.15;
      if (this.dataArray && this.dataArray.length) {
        const idx = Math.min(this.dataArray.length - 1, Math.floor((i / this.barCount) * this.dataArray.length));
        norm = Math.max(0.12, this.dataArray[idx] / 255);
      } else {
        norm = 0.25 + 0.35 * Math.abs(Math.sin(t + i * 0.45));
      }
      const h = Math.max(4, Math.round(norm * (height - 2)));
      const x = i * (barW + gap);
      this.ctx.fillRect(x, height - h, barW, h);
    }
  }
}
