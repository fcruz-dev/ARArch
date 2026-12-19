// Iconos clickeables sobre el modelo + ficha de información.
//
// Rendimiento:
//   - todos los iconos son UN solo THREE.Points → 1 draw call, sin importar cuántos sean
//   - el ícono (círculo + "i") se dibuja en el shader: sin texturas
//   - tamaño fijo en pantalla (no crece ni se achica con la distancia)
//   - la selección se hace en espacio de pantalla (proyectar N puntos), no con raycast por frame;
//     solo al tocar se hace UN raycast contra el edificio para descartar iconos tapados

import * as THREE from 'three';

const STATUS = {
  disponible: { label: 'Disponible', color: '#22c55e' },
  reservado: { label: 'Reservado', color: '#f59e0b' },
  vendido: { label: 'Vendido', color: '#9ca3af' },
};
const ICON_CSS_PX = 30;   // diámetro del ícono en píxeles CSS
const HIT_CSS_PX = 26;    // radio de toque (un poco más grande que el ícono, para dedos)

const vertexShader = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSelected;
  uniform float uSize;
  varying vec3 vColor;
  varying float vSelected;
  void main() {
    vColor = aColor;
    vSelected = aSelected;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = uSize * (1.0 + 0.3 * aSelected);
  }
`;
const fragmentShader = /* glsl */ `
  varying vec3 vColor;
  varying float vSelected;
  void main() {
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    p.y = -p.y;
    float r = length(p);
    if (r > 1.0) discard;
    vec3 ring = mix(vec3(1.0), vec3(1.0, 0.85, 0.2), vSelected);
    vec3 col = r > 0.78 ? ring : vColor;
    float dotI = step(length(p - vec2(0.0, 0.38)), 0.12);
    float stem = step(abs(p.x), 0.09) * step(-0.46, p.y) * step(p.y, 0.18);
    col = mix(col, vec3(1.0), max(dotI, stem));
    gl_FragColor = vec4(col, 1.0);
  }
`;

export class Hotspots {
  /**
   * @param {object[]} units  datos de data/unidades.json
   * @param {THREE.Mesh[]} target  mallas del edificio, para saber si un ícono está tapado
   * @param {HTMLElement} panel  contenedor de la ficha
   */
  constructor(units, target, panel) {
    this.units = units;
    this.target = target;
    this.panel = panel;
    this.selected = -1;
    this.onChange = () => {};

    const n = units.length;
    const positions = new Float32Array(n * 3);
    const colors = new Float32Array(n * 3);
    const c = new THREE.Color();
    units.forEach((u, i) => {
      positions.set(u.posicion, i * 3);
      c.set(STATUS[u.estado]?.color ?? '#3b82f6').convertLinearToSRGB(); // el shader escribe el color tal cual (sRGB)
      colors.set([c.r, c.g, c.b], i * 3);
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
    this.selectedAttr = new THREE.BufferAttribute(new Float32Array(n), 1);
    geometry.setAttribute('aSelected', this.selectedAttr);

    this.material = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: { uSize: { value: ICON_CSS_PX } },
    });
    this.points = new THREE.Points(geometry, this.material);
    this.points.matrixAutoUpdate = false;
    this.points.renderOrder = 1;

    // objetos reutilizados (sin asignar memoria en cada toque)
    this.v = new THREE.Vector3();
    this.camPos = new THREE.Vector3();
    this.dir = new THREE.Vector3();
    this.raycaster = new THREE.Raycaster();

    panel.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) this.select(-1); });
  }

  /** Píxeles reales del framebuffer por cada píxel CSS (devicePixelRatio, o el de la capa XR). */
  setPixelRatio(ratio) {
    this.material.uniforms.uSize.value = ICON_CSS_PX * ratio;
  }

  /** Devuelve el índice del ícono bajo (x, y) en píxeles CSS, o -1. */
  pick(x, y, camera) {
    const { v, camPos, dir } = this;
    camera.updateMatrixWorld();
    camPos.setFromMatrixPosition(camera.matrixWorld);
    const pos = this.points.geometry.attributes.position;
    let best = -1, bestD = HIT_CSS_PX;
    const candidates = [];
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(this.points.matrixWorld).project(camera);
      if (v.z > 1 || v.z < -1) continue; // detrás de la cámara o fuera del rango
      const sx = ((v.x + 1) / 2) * innerWidth;
      const sy = ((1 - v.y) / 2) * innerHeight;
      const d = Math.hypot(sx - x, sy - y);
      if (d < HIT_CSS_PX) candidates.push([d, i]);
    }
    candidates.sort((a, b) => a[0] - b[0]);
    for (const [d, i] of candidates) {
      if (d >= bestD) break;
      if (!this.isOccluded(i)) { best = i; break; }
    }
    return best;
  }

  isOccluded(i) {
    const { v, camPos, dir } = this;
    v.fromBufferAttribute(this.points.geometry.attributes.position, i).applyMatrix4(this.points.matrixWorld);
    const dist = camPos.distanceTo(v);
    dir.subVectors(v, camPos).normalize();
    this.raycaster.set(camPos, dir);
    this.raycaster.far = dist;
    const hit = this.raycaster.intersectObjects(this.target, false)[0];
    // margen: el ícono está 1,2 m fuera de la fachada; si lo primero que se toca está antes, está tapado
    const scale = this.points.matrixWorld.getMaxScaleOnAxis();
    return !!hit && hit.distance < dist - 0.6 * scale;
  }

  select(i) {
    if (this.selected >= 0) this.selectedAttr.setX(this.selected, 0);
    this.selected = i;
    if (i >= 0) this.selectedAttr.setX(i, 1);
    this.selectedAttr.needsUpdate = true;
    this.renderPanel();
    this.onChange();
  }

  renderPanel() {
    const u = this.units[this.selected];
    if (!u) { this.panel.hidden = true; return; }
    const st = STATUS[u.estado] ?? { label: u.estado, color: '#3b82f6' };
    const total = u.superficieUtil + u.terraza;
    const m2 = (n) => `${n.toLocaleString('es-CL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} m²`;
    const uf = (n, d = 0) => n.toLocaleString('es-CL', { minimumFractionDigits: d, maximumFractionDigits: d });
    this.panel.innerHTML = `
      <div class="info-head">
        <div>
          <div class="info-title">Depto ${u.id}</div>
          <div class="info-sub">Piso ${u.piso} · ${u.dormitorios} dorm. · ${u.banos} baño${u.banos > 1 ? 's' : ''}</div>
        </div>
        <span class="badge" style="--c:${st.color}">${st.label}</span>
      </div>
      <div class="info-price">UF ${uf(u.precioUF)}</div>
      <dl class="info-list">
        <dt>Superficie útil</dt><dd>${m2(u.superficieUtil)}</dd>
        <dt>Terraza</dt><dd>${m2(u.terraza)}</dd>
        <dt>Superficie total</dt><dd>${m2(total)}</dd>
        <dt>UF/m² útil</dt><dd>${uf(u.precioUF / u.superficieUtil, 1)}</dd>
        <dt>Orientación</dt><dd>${u.orientacion}</dd>
      </dl>
      <div class="info-foot">
        <span>Datos de ejemplo</span>
        <button data-close>Cerrar</button>
      </div>`;
    this.panel.hidden = false;
  }
}

export const STATUS_LEGEND = STATUS;
