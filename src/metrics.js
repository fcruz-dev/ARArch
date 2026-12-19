// Panel de métricas de rendimiento.
// Diseñado para no afectar lo que mide: buffers fijos (sin asignar memoria por frame)
// y el DOM/gráfico se actualizan solo 4 veces por segundo.

const WINDOW = 240;            // frames que se guardan para estadísticas
const UI_INTERVAL_MS = 250;    // refresco del panel
const REFRESH_RATES = [120, 90, 72, 60, 45, 30];

export class Metrics {
  constructor(renderer, listEl, graphEl) {
    this.renderer = renderer;
    this.listEl = listEl;
    this.graph = graphEl;
    this.ctx = graphEl.getContext('2d');

    this.dt = new Float32Array(WINDOW);      // intervalo entre frames (ms)
    this.cpu = new Float32Array(WINDOW);     // tiempo de CPU de renderer.render (ms)
    this.scratch = new Float32Array(WINDOW); // copia para ordenar (percentiles)
    this.head = 0;
    this.count = 0;

    this.targetMs = 1000 / 60;
    this.load = {};      // métricas de carga, fijadas una vez
    this.info = {};      // draw calls / triángulos del último frame
    this.mode = '3D';
    this.extra = {};     // datos de la sesión (escala, resolución XR, etc.)
    this.idle = true;
    this.result = null;
    this.gpu = detectGpu(renderer);
    this.rows = {};
    this.lastUi = 0;
    this.reset();
    this.buildRows();
  }

  reset() {
    this.head = 0;
    this.count = 0;
    this.last = null;
    this.frames = 0;
    this.jank = 0;
    this.startedAt = performance.now();
  }

  setLoad(key, value) { this.load[key] = value; }
  setMode(mode, extra = {}) { this.mode = mode; this.extra = extra; this.reset(); }

  /** Llamar cuando no se renderizó (modo bajo demanda): corta el intervalo. */
  markIdle() { this.last = null; this.idle = true; }

  /** Llamar después de cada renderer.render(). t = timestamp del frame. */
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
    const r = this.renderer.info.render;
    this.info.calls = r.calls;
    this.info.triangles = r.triangles;
  }

  stats() {
    const n = this.count;
    if (n < 2) return null;
    let sum = 0, max = 0, cpuSum = 0, cpuMax = 0;
    for (let i = 0; i < n; i++) {
      const d = this.dt[i];
      sum += d; if (d > max) max = d;
      cpuSum += this.cpu[i]; if (this.cpu[i] > cpuMax) cpuMax = this.cpu[i];
      this.scratch[i] = d;
    }
    const sorted = this.scratch.subarray(0, n).sort();
    const median = sorted[n >> 1];
    const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
    // Hz objetivo = la tasa de refresco más cercana a la mediana
    const hz = REFRESH_RATES.reduce((a, b) => (Math.abs(1000 / b - median) < Math.abs(1000 / a - median) ? b : a));
    this.targetMs = 1000 / hz;
    const avg = sum / n;
    return {
      fps: 1000 / avg, avgMs: avg, p95Ms: p95, maxMs: max, targetHz: hz,
      cpuAvgMs: cpuSum / n, cpuMaxMs: cpuMax,
      jank: this.jank, jankPct: this.frames ? (100 * this.jank) / this.frames : 0,
    };
  }

  /** Guarda el resultado de un benchmark para mostrarlo fijo en el panel. */
  saveResult(label) {
    const s = this.stats();
    if (!s) return;
    this.result = `${label}: ${s.fps.toFixed(1)} fps · p95 ${s.p95Ms.toFixed(1)} ms · lentos ${s.jankPct.toFixed(1)} %`;
  }

  /** Llamar en cada vuelta del loop; actualiza el DOM solo cada 250 ms. */
  tick(now) {
    if (now - this.lastUi < UI_INTERVAL_MS) return;
    this.lastUi = now;
    this.updatePanel();
    this.drawGraph();
  }

  snapshot() {
    const info = this.renderer.info;
    const gl = this.renderer.getContext();
    const size = { w: gl.drawingBufferWidth, h: gl.drawingBufferHeight };
    return {
      fecha: new Date().toISOString(),
      modo: this.mode,
      ...this.extra,
      frame: this.stats(),
      drawCalls: this.info.calls ?? 0,
      triangulos: this.info.triangles ?? 0,
      geometrias: info.memory.geometries,
      texturas: info.memory.textures,
      programas: info.programs?.length ?? 0,
      resolucion: this.extra.xrResolution ?? `${size.w}×${size.h}`,
      memoriaJsMB: performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      carga: this.load,
      gpu: this.gpu,
      dpr: devicePixelRatio,
      userAgent: navigator.userAgent,
    };
  }

  buildRows() {
    const defs = [
      ['mode', 'Modo'], ['fps', 'FPS'], ['frame', 'Frame prom · p95 · máx'], ['hz', 'Hz objetivo'],
      ['jank', 'Frames lentos'], ['cpu', 'CPU render prom · máx'], ['calls', 'Draw calls'],
      ['tris', 'Triángulos'], ['mem', 'Geom · Tex · Programas'], ['res', 'Resolución'],
      ['heap', 'Memoria JS'], ['dl', 'Descarga modelo'], ['parse', 'Decodificación'],
      ['compile', 'Compilar shaders'], ['first', 'Primer frame'], ['gpu', 'GPU'], ['result', 'Último benchmark'],
    ];
    const frag = document.createDocumentFragment();
    for (const [key, label] of defs) {
      const dt = document.createElement('dt'); dt.textContent = label;
      const dd = document.createElement('dd'); dd.textContent = '—';
      frag.append(dt, dd);
      this.rows[key] = dd;
    }
    this.listEl.append(frag);
  }

  set(key, text) {
    const el = this.rows[key];
    if (el.textContent !== text) el.textContent = text;
  }

  updatePanel() {
    const s = this.stats();
    const info = this.renderer.info;
    const gl = this.renderer.getContext();
    const L = this.load;

    this.set('mode', this.mode + (this.extra.escala ? ` · ${this.extra.escala}` : ''));
    if (this.idle) {
      this.set('fps', s ? `en reposo · último ${s.fps.toFixed(1)}` : 'en reposo (render bajo demanda)');
    } else if (s) {
      this.set('fps', s.fps.toFixed(1));
    }
    if (s) {
      this.set('frame', `${s.avgMs.toFixed(1)} · ${s.p95Ms.toFixed(1)} · ${s.maxMs.toFixed(1)} ms`);
      this.set('hz', `${s.targetHz} Hz (${(1000 / s.targetHz).toFixed(1)} ms)`);
      this.set('jank', `${s.jank} (${s.jankPct.toFixed(1)} %)`);
      this.set('cpu', `${s.cpuAvgMs.toFixed(2)} · ${s.cpuMaxMs.toFixed(2)} ms`);
    }
    this.set('calls', String(this.info.calls ?? 0));
    this.set('tris', (this.info.triangles ?? 0).toLocaleString('es'));
    this.set('mem', `${info.memory.geometries} · ${info.memory.textures} · ${info.programs?.length ?? 0}`);
    this.set('res', this.extra.xrResolution ?? `${gl.drawingBufferWidth}×${gl.drawingBufferHeight}`);
    this.set('heap', performance.memory ? `${(performance.memory.usedJSHeapSize / 1048576).toFixed(1)} MB` : 'n/d (solo Chrome)');
    if (L.bytes != null) this.set('dl', `${(L.bytes / 1024).toFixed(0)} KB · ${L.downloadMs.toFixed(0)} ms`);
    if (L.parseMs != null) this.set('parse', `${L.parseMs.toFixed(0)} ms`);
    if (L.compileMs != null) this.set('compile', `${L.compileMs.toFixed(0)} ms`);
    if (L.firstFrameMs != null) this.set('first', `${L.firstFrameMs.toFixed(0)} ms desde que abrió la página`);
    this.set('gpu', this.gpu);
    this.set('result', this.result ?? '—');
  }

  drawGraph() {
    const { ctx, graph } = this;
    const w = graph.width, h = graph.height;
    ctx.clearRect(0, 0, w, h);
    const scaleMax = this.targetMs * 3; // el gráfico llega hasta 3x el presupuesto
    // línea del presupuesto
    const yT = h - (this.targetMs / scaleMax) * h;
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillRect(0, yT, w, 1);
    const n = this.count;
    const barW = w / WINDOW;
    for (let i = 0; i < n; i++) {
      const idx = (this.head - n + i + WINDOW) % WINDOW;
      const d = this.dt[idx];
      const bh = Math.min(h, (d / scaleMax) * h);
      ctx.fillStyle = d > this.targetMs * 1.5 ? '#ff6b6b' : '#5ad08a';
      ctx.fillRect((WINDOW - n + i) * barW, h - bh, Math.max(1, barW - 0.2), bh);
    }
  }
}

function detectGpu(renderer) {
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const name = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  return String(name).replace(/^ANGLE \((.*)\)$/, '$1');
}
