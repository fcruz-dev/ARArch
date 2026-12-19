// Panel de métricas opcional: solo se carga si la URL tiene ?stats
// Diseñado para no afectar lo que mide: buffers fijos (sin asignar memoria por frame)
// y el DOM/gráfico se actualizan solo 4 veces por segundo.

const WINDOW = 240;
const UI_INTERVAL_MS = 250;
const REFRESH_RATES = [120, 90, 72, 60, 45, 30];

export class Metrics {
  constructor(renderer) {
    this.renderer = renderer;
    this.dt = new Float32Array(WINDOW);
    this.cpu = new Float32Array(WINDOW);
    this.scratch = new Float32Array(WINDOW);
    this.targetMs = 1000 / 60;
    this.load = {};
    this.mode = '3D';
    this.idle = true;
    this.lastUi = 0;
    this.gpu = detectGpu(renderer);
    this.reset();
    this.buildPanel();
  }

  reset() { this.head = 0; this.count = 0; this.last = null; this.frames = 0; this.jank = 0; }
  setLoad(key, value) { this.load[key] = value; }
  setMode(mode) { this.mode = mode; this.reset(); }
  markIdle() { this.last = null; this.idle = true; }

  frame(t, cpuMs) {
    this.idle = false;
    if (this.last !== null) {
      const d = t - this.last;
      this.dt[this.head] = d;
      this.cpu[this.head] = cpuMs;
      this.head = (this.head + 1) % WINDOW;
      if (this.count < WINDOW) this.count++;
      this.frames++;
      if (d > this.targetMs * 1.5) this.jank++;
    }
    this.last = t;
    this.calls = this.renderer.info.render.calls;
    this.triangles = this.renderer.info.render.triangles;
  }

  stats() {
    const n = this.count;
    if (n < 2) return null;
    let sum = 0, max = 0, cpuSum = 0;
    for (let i = 0; i < n; i++) {
      sum += this.dt[i]; if (this.dt[i] > max) max = this.dt[i];
      cpuSum += this.cpu[i];
      this.scratch[i] = this.dt[i];
    }
    const sorted = this.scratch.subarray(0, n).sort();
    const median = sorted[n >> 1];
    const hz = REFRESH_RATES.reduce((a, b) => (Math.abs(1000 / b - median) < Math.abs(1000 / a - median) ? b : a));
    this.targetMs = 1000 / hz;
    return {
      fps: 1000 / (sum / n), avgMs: sum / n, p95Ms: sorted[Math.min(n - 1, Math.floor(n * 0.95))], maxMs: max,
      targetHz: hz, cpuAvgMs: cpuSum / n, jankPct: this.frames ? (100 * this.jank) / this.frames : 0,
    };
  }

  tick(now) {
    if (now - this.lastUi < UI_INTERVAL_MS) return;
    this.lastUi = now;
    const s = this.stats();
    const gl = this.renderer.getContext();
    const mem = this.renderer.info.memory;
    const loads = Object.entries(this.load)
      .map(([k, v]) => `${k}: ${(v.bytes / 1024).toFixed(0)} KB · ${v.downloadMs.toFixed(0)}+${v.parseMs.toFixed(0)}+${v.compileMs.toFixed(0)} ms`);
    const lines = [
      `${this.mode} · ${this.idle ? 'en reposo' : s ? `${s.fps.toFixed(1)} fps` : '…'}`,
      s ? `frame ${s.avgMs.toFixed(1)} / p95 ${s.p95Ms.toFixed(1)} / máx ${s.maxMs.toFixed(1)} ms · ${s.targetHz} Hz` : '',
      s ? `lentos ${s.jankPct.toFixed(1)} % · CPU render ${s.cpuAvgMs.toFixed(2)} ms` : '',
      `draw calls ${this.calls ?? 0} · tris ${(this.triangles ?? 0).toLocaleString('es')}`,
      `geom ${mem.geometries} · tex ${mem.textures} · ${gl.drawingBufferWidth}×${gl.drawingBufferHeight}`,
      ...loads,
      this.gpu,
    ].filter(Boolean);
    const text = lines.join('\n');
    if (this.text.textContent !== text) this.text.textContent = text;
    this.drawGraph();
  }

  buildPanel() {
    const el = document.createElement('section');
    el.id = 'metrics';
    el.className = 'card';
    this.graph = document.createElement('canvas');
    this.graph.width = 240; this.graph.height = 48;
    this.text = document.createElement('pre');
    el.append(this.graph, this.text);
    document.getElementById('ui').append(el);
    this.ctx = this.graph.getContext('2d');
  }

  drawGraph() {
    const { ctx, graph } = this;
    const w = graph.width, h = graph.height;
    ctx.clearRect(0, 0, w, h);
    const scaleMax = this.targetMs * 3;
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillRect(0, h - (this.targetMs / scaleMax) * h, w, 1);
    const n = this.count, barW = w / WINDOW;
    for (let i = 0; i < n; i++) {
      const d = this.dt[(this.head - n + i + WINDOW) % WINDOW];
      const bh = Math.min(h, (d / scaleMax) * h);
      ctx.fillStyle = d > this.targetMs * 1.5 ? '#ff6b6b' : '#5ad08a';
      ctx.fillRect((WINDOW - n + i) * barW, h - bh, Math.max(1, barW - 0.2), bh);
    }
  }
}

function detectGpu(renderer) {
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
}
