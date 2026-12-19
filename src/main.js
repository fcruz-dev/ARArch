import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Hotspots } from './hotspots.js';

const MODELS = {
  apartment: { url: 'model/apartment.glb', defaultScale: 50 },  // 1:50 ≈ 21 cm de ancho
  building: { url: 'model/building.glb', defaultScale: 200, units: 'data/unidades.json' }, // 1:200 ≈ 31 cm de ancho
};
const SCALE_MIN = 1;      // 1:1 (tamaño real)
const SCALE_MAX = 1000;   // 1:1000

const $ = (id) => document.getElementById(id);
const ui = $('ui');

// ───────────────────────── Renderer ─────────────────────────
// Ajustes pensados para móvil: sin MSAA, sin stencil, sin sombras, sin tone mapping, sin luces.
const renderer = new THREE.WebGLRenderer({
  antialias: false,
  alpha: true,                       // la cámara del teléfono se ve detrás en AR
  powerPreference: 'high-performance',
  stencil: false,
  depth: true,
  preserveDrawingBuffer: false,
  logarithmicDepthBuffer: false,
});
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.shadowMap.enabled = false;
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local');
renderer.domElement.id = 'scene';
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
const BG = new THREE.Color(0x1b1e24);
scene.background = BG;
// Sin luces: los modelos usan KHR_materials_unlit → MeshBasicMaterial (el shader más barato).

const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.05, 500);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

// Jerarquía:  root (posición del hit-test + escala)
//               └ pivot (giro con el dedo; está a media altura del modelo para girar sobre su centro)
//                   └ modelo (matrices estáticas)
const root = new THREE.Group();
const pivot = new THREE.Group();
pivot.rotation.order = 'YXZ';
root.add(pivot);
scene.add(root);

let needsRender = true;     // fuera de AR solo se dibuja cuando algo cambia
let current = null;         // { key, object, size, height }
const cache = new Map();    // modelos ya cargados
const stats = new URLSearchParams(location.search).has('stats') ? await loadStats() : null;

function resize() {
  if (renderer.xr.isPresenting) return;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  for (const entry of cache.values()) entry.hotspots?.setPixelRatio(renderer.getPixelRatio());
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  needsRender = true;
}
addEventListener('resize', resize);
resize();
controls.addEventListener('change', () => { needsRender = true; });

// ───────────────────────── Carga de modelos ─────────────────────────
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

async function fetchWithProgress(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} al pedir ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    $('progress').textContent = total ? `${Math.round((100 * received) / total)} %` : `${(received / 1024).toFixed(0)} KB`;
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out.buffer;
}

async function getModel(key) {
  if (cache.has(key)) return cache.get(key);
  const t0 = performance.now();
  const unitsPromise = MODELS[key].units ? fetch(MODELS[key].units).then((r) => r.json()) : null; // en paralelo
  const buffer = await fetchWithProgress(MODELS[key].url);
  const t1 = performance.now();
  const gltf = await loader.parseAsync(buffer, '');
  const t2 = performance.now();

  const object = gltf.scene;
  object.traverse((o) => {
    o.matrixAutoUpdate = false;          // matrices estáticas: no se recalculan cada frame
    o.updateMatrix();
    if (o.isMesh) o.material.side = THREE.FrontSide;
  });
  const box = new THREE.Box3().setFromObject(object);
  const size = box.getSize(new THREE.Vector3());
  // El modelo viene centrado en X/Z con el piso en Y=0; se baja media altura para que el pivote quede en su centro
  object.position.y = -size.y / 2;
  object.updateMatrix();

  // Iconos de departamentos (si el modelo tiene datos de unidades)
  let hotspots = null;
  if (unitsPromise) {
    const { unidades } = await unitsPromise;
    const meshes = [];
    object.traverse((o) => { if (o.isMesh) meshes.push(o); });
    hotspots = new Hotspots(unidades, meshes, $('info'));
    hotspots.setPixelRatio(renderer.getPixelRatio());
    hotspots.onChange = () => { needsRender = true; };
    object.add(hotspots.points);
  }

  // Compilar el shader antes de mostrarlo, para que no haya un tirón en el primer frame
  pivot.add(object);
  object.visible = true;
  await renderer.compileAsync(object, camera, scene);
  pivot.remove(object);

  const entry = { key, object, size, hotspots };
  cache.set(key, entry);
  stats?.setLoad(key, { bytes: buffer.byteLength, downloadMs: t1 - t0, parseMs: t2 - t1, compileMs: performance.now() - t2 });
  return entry;
}

let switching = 0;
async function showModel(key) {
  const ticket = ++switching;
  document.querySelectorAll('[data-model]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.model === key)));
  $('loading').hidden = cache.has(key);
  const entry = await getModel(key);
  if (ticket !== switching) return;      // el usuario ya eligió otro mientras cargaba
  $('loading').hidden = true;

  if (current) { pivot.remove(current.object); current.hotspots?.select(-1); }
  current = entry;
  $('legend').hidden = !entry.hotspots;
  pivot.add(entry.object);
  pivot.position.y = entry.size.y / 2;
  pivot.rotation.set(0, 0, 0);
  setScale(MODELS[key].defaultScale);
  usdzUrl = null;

  if (!renderer.xr.isPresenting) frameCamera();
  needsRender = true;
}

function frameCamera() {
  const { size } = current;
  const radius = Math.max(size.x, size.y, size.z);
  // Distancia para que la esfera que envuelve al modelo quepa en el lado más angosto (pantallas verticales)
  const sphere = size.length() / 2;
  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const dist = (sphere / Math.sin(Math.min(vFov, hFov) / 2)) * 0.9;
  const dir = new THREE.Vector3(0.7, 0.75, 0.95).normalize();
  controls.target.set(0, size.y * 0.35, 0);
  camera.position.copy(controls.target).addScaledVector(dir, dist);
  controls.minDistance = radius * 0.15;
  controls.maxDistance = Math.max(radius * 4, dist * 1.5);
  camera.far = Math.max(radius * 10, dist * 3);
  camera.near = radius / 1000;
  camera.updateProjectionMatrix();
  controls.update();
}

document.querySelectorAll('[data-model]').forEach((btn) => {
  btn.addEventListener('click', () => showModel(btn.dataset.model).catch(showError));
});

// ───────────────────────── Escala ─────────────────────────
// El slider es logarítmico: 1:1 … 1:1000. En AR cambia el tamaño en vivo;
// en la vista 3D el modelo no cambia (la cámara ya hace zoom) y se muestra el tamaño que tendrá en AR.
let scaleN = 50;
const scaleSlider = $('scale');
const logMin = Math.log(SCALE_MIN), logMax = Math.log(SCALE_MAX);
const nToSlider = (n) => Math.round(((logMax - Math.log(n)) / (logMax - logMin)) * 1000);
const sliderToN = (v) => Math.exp(logMax - (v / 1000) * (logMax - logMin));

function setScale(n, fromSlider = false) {
  scaleN = Math.min(SCALE_MAX, Math.max(SCALE_MIN, n));
  if (!fromSlider) scaleSlider.value = nToSlider(scaleN);
  if (renderer.xr.isPresenting) root.scale.setScalar(1 / scaleN);
  if (current) {
    const w = current.size.x / scaleN, d = current.size.z / scaleN, h = current.size.y / scaleN;
    $('scale-out').textContent = `1:${formatN(scaleN)} · ${formatLen(w)} × ${formatLen(d)} × ${formatLen(h)}`;
  }
  usdzUrl = null; // la escala cambia el USDZ de iOS
}
const formatN = (n) => (n < 10 ? n.toFixed(1).replace('.0', '') : String(Math.round(n)));
const formatLen = (m) => (m >= 1 ? `${m.toFixed(1)} m` : `${Math.round(m * 100)} cm`);
scaleSlider.addEventListener('input', () => setScale(sliderToN(+scaleSlider.value), true));

// ───────────────────────── AR con WebXR (Android/Chrome) ─────────────────────────
let xrSession = null;
let hitTestSource = null;
let placed = false;
let xrRefSpace = null;
const tmpPos = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
const tmpScale = new THREE.Vector3();

const reticle = new THREE.Mesh(
  new THREE.RingGeometry(0.06, 0.08, 32).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffffff })
);
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

function hint(text) { $('hint').hidden = !text; $('hint').textContent = text || ''; }

async function startHitTest() {
  const viewerSpace = await xrSession.requestReferenceSpace('viewer');
  hitTestSource = await xrSession.requestHitTestSource({ space: viewerSpace });
  hint('Apunta al piso o a una mesa y toca la pantalla para colocar el modelo.');
}

function stopHitTest() {
  // El hit-test es de lo más caro por frame: se apaga apenas se coloca el modelo
  hitTestSource?.cancel();
  hitTestSource = null;
  reticle.visible = false;
}

async function startAR() {
  xrSession = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['hit-test'],          // solo lo necesario: nada de depth-sensing / light-estimation
    optionalFeatures: ['dom-overlay'],
    domOverlay: { root: ui },
  });
  xrSession.addEventListener('end', onSessionEnd);
  xrSession.addEventListener('select', onSelect);
  await renderer.xr.setSession(xrSession);
  xrRefSpace = renderer.xr.getReferenceSpace();

  document.body.classList.add('in-ar');
  scene.background = null;
  root.visible = false;
  placed = false;
  root.position.set(0, 0, 0);
  pivot.rotation.set(0, 0, 0);
  root.scale.setScalar(1 / scaleN);
  // Los iconos miden lo mismo en pantalla: se ajustan a los píxeles reales de la capa XR
  const layer = xrSession.renderState.baseLayer;
  const xrPixelRatio = layer ? layer.framebufferWidth / innerWidth : devicePixelRatio;
  for (const entry of cache.values()) entry.hotspots?.setPixelRatio(xrPixelRatio);
  await startHitTest();
  stats?.setMode('AR (WebXR)');
}

function onSelect() {
  if (!reticle.visible || placed) return;
  reticle.matrix.decompose(tmpPos, tmpQuat, tmpScale);
  root.position.copy(tmpPos);
  root.visible = true;
  placed = true;
  stopHitTest();
  hint('Arrastra con un dedo para girar · pellizca con dos para escalar');
  setTimeout(() => { if (placed) hint(''); }, 3500);
}

function onSessionEnd() {
  stopHitTest();
  xrSession = null;
  placed = false;
  pointers.clear();
  document.body.classList.remove('in-ar');
  scene.background = BG;
  root.position.set(0, 0, 0);
  root.scale.setScalar(1);
  pivot.rotation.set(0, 0, 0);
  root.visible = true;
  hint('');
  resize();
  stats?.setMode('3D');
}

$('replace').addEventListener('click', () => {
  if (!xrSession) return;
  root.visible = false;
  placed = false;
  pivot.rotation.set(0, 0, 0);
  startHitTest();
});
$('exit-ar').addEventListener('click', () => xrSession?.end());
// Los toques sobre la interfaz no colocan el modelo
ui.addEventListener('beforexrselect', (e) => {
  if (e.target.closest('button, input, label, .card')) e.preventDefault();
});

// ───────────────────────── Gestos en AR: girar y escalar ─────────────────────────
// 1 dedo: horizontal gira alrededor del eje vertical, vertical inclina el modelo.
// 2 dedos: pellizcar cambia la escala (y mueve el slider).
const pointers = new Map();
let pinchStart = null;   // { dist, n }

function isGestureTarget(e) {
  return xrSession && placed && !e.target.closest('.card, button, input, .bar');
}
function pinchDistance() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

ui.addEventListener('pointerdown', (e) => {
  if (!isGestureTarget(e)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, travel: 0 });
  pinchStart = pointers.size === 2 ? { dist: pinchDistance(), n: scaleN } : null;
  if (pointers.size > 1) for (const p of pointers.values()) p.travel = Infinity; // dos dedos nunca es un toque
});
ui.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  p.travel += Math.hypot(dx, dy);
  if (pointers.size === 1) {
    pivot.rotation.y += (dx / innerWidth) * Math.PI * 2;
    pivot.rotation.x = THREE.MathUtils.clamp(pivot.rotation.x + (dy / innerHeight) * Math.PI, -Math.PI / 2, Math.PI / 2);
  } else if (pointers.size === 2 && pinchStart) {
    setScale(pinchStart.n * (pinchStart.dist / Math.max(1, pinchDistance())));
  }
});
const endPointer = (e) => {
  const p = pointers.get(e.pointerId);
  pointers.delete(e.pointerId);
  pinchStart = pointers.size === 2 ? { dist: pinchDistance(), n: scaleN } : null;
  // Toque corto con un dedo (casi sin moverse) = elegir un ícono
  if (e.type === 'pointerup' && p && p.travel < TAP_MAX_TRAVEL && pointers.size === 0) {
    tapHotspot(e.clientX, e.clientY, renderer.xr.getCamera());
  }
};
ui.addEventListener('pointerup', endPointer);
ui.addEventListener('pointercancel', endPointer);

// ───────────────────────── Iconos de departamentos ─────────────────────────
const TAP_MAX_TRAVEL = 8; // px: más que esto es un arrastre (girar), no un toque

function tapHotspot(x, y, cam) {
  const hs = current?.hotspots;
  if (!hs) return;
  const i = hs.pick(x, y, cam);
  hs.select(i);   // tocar fuera de un ícono cierra la ficha
}

// Vista 3D: un click sin arrastrar elige un ícono (arrastrar sigue girando la cámara)
let down3D = null;
renderer.domElement.addEventListener('pointerdown', (e) => { down3D = { x: e.clientX, y: e.clientY }; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!down3D || renderer.xr.isPresenting) return;
  const moved = Math.hypot(e.clientX - down3D.x, e.clientY - down3D.y);
  down3D = null;
  if (moved < TAP_MAX_TRAVEL) tapHotspot(e.clientX, e.clientY, camera);
});

// ───────────────────────── AR en iOS: Quick Look (USDZ) ─────────────────────────
let usdzUrl = null;

async function openQuickLook() {
  if (!current) return;
  if (!usdzUrl) {
    const btn = $('ar-btn');
    btn.textContent = 'Preparando AR…';
    btn.disabled = true;
    const { USDZExporter } = await import('three/addons/exporters/USDZExporter.js');
    const exportScene = new THREE.Scene();
    const group = new THREE.Group();
    group.scale.setScalar(1 / scaleN);
    exportScene.add(group);
    const object = current.object;
    // Quick Look no entiende atributos cuantizados: se pasan a float32 solo para exportar (piso en Y=0)
    const lift = new THREE.Matrix4().makeTranslation(0, current.size.y / 2, 0);
    object.traverse((o) => {
      if (!o.isMesh) return;
      o.updateWorldMatrix(true, false);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', toFloat32(o.geometry.attributes.position));
      if (o.geometry.attributes.color) g.setAttribute('color', toFloat32(o.geometry.attributes.color));
      if (o.geometry.index) g.setIndex(o.geometry.index);
      g.applyMatrix4(new THREE.Matrix4().copy(lift).multiply(relativeMatrix(o, object)));
      g.computeVertexNormals();
      group.add(new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, vertexColors: true })));
    });
    const data = await new USDZExporter().parseAsync(exportScene);
    usdzUrl = URL.createObjectURL(new Blob([data], { type: 'model/vnd.usdz+zip' }));
    btn.textContent = 'Ver en AR';
    btn.disabled = false;
  }
  const a = $('ql');
  a.href = `${usdzUrl}#allowsContentScaling=1`;
  a.click();
}

// Matriz de un mesh relativa a la raíz del modelo (sin el pivote ni la posición en escena)
function relativeMatrix(mesh, modelRoot) {
  const m = new THREE.Matrix4();
  for (let o = mesh; o && o !== modelRoot.parent; o = o.parent) m.premultiply(o.matrix);
  return m;
}

function toFloat32(attr) {
  const n = attr.itemSize;
  const out = new Float32Array(attr.count * n);
  for (let i = 0; i < attr.count; i++) {
    out[i * n] = attr.getX(i);
    if (n > 1) out[i * n + 1] = attr.getY(i);
    if (n > 2) out[i * n + 2] = attr.getZ(i);
    if (n > 3) out[i * n + 3] = attr.getW(i);
  }
  return new THREE.BufferAttribute(out, n);
}

// ───────────────────────── Botón AR ─────────────────────────
async function setupArButton() {
  const btn = $('ar-btn');
  const webxr = navigator.xr ? await navigator.xr.isSessionSupported('immersive-ar').catch(() => false) : false;
  const quickLook = document.createElement('a').relList.supports?.('ar');
  if (webxr) {
    btn.textContent = 'Ver en AR';
    btn.disabled = false;
    btn.onclick = () => startAR().catch((err) => hint(`No se pudo abrir AR: ${err.message}`));
  } else if (quickLook) {
    btn.textContent = 'Ver en AR';
    btn.disabled = false;
    btn.onclick = () => openQuickLook().catch((err) => hint(`No se pudo preparar el AR: ${err.message}`));
  } else {
    btn.textContent = 'AR no disponible aquí';
    btn.title = 'Abre esta página en Chrome para Android (ARCore) o en Safari de iPhone/iPad.';
  }
}

function showError(err) {
  $('loading').hidden = false;
  $('loading').textContent = `Error al cargar el modelo: ${err.message}`;
  console.error(err);
}

// ───────────────────────── Métricas opcionales (?stats) ─────────────────────────
// No hay panel por defecto; agregando ?stats a la URL se carga el módulo de métricas.
async function loadStats() {
  const { Metrics } = await import('./metrics.js');
  return new Metrics(renderer);
}

// ───────────────────────── Loop ─────────────────────────
renderer.setAnimationLoop((t, frame) => {
  const inXR = renderer.xr.isPresenting;

  if (inXR && frame && hitTestSource) {
    const results = frame.getHitTestResults(hitTestSource);
    if (results.length) {
      const pose = results[0].getPose(xrRefSpace);
      reticle.visible = true;
      reticle.matrix.fromArray(pose.transform.matrix);
    } else {
      reticle.visible = false;
    }
  }

  if (!inXR && controls.update()) needsRender = true;

  // En AR siempre se dibuja (la cámara se mueve); fuera de AR solo si algo cambió
  if (inXR || needsRender) {
    const c0 = performance.now();
    renderer.render(scene, camera);
    stats?.frame(t, performance.now() - c0);
    needsRender = false;
  } else {
    stats?.markIdle();
  }
  stats?.tick(performance.now());
});

setupArButton();
showModel('apartment').catch(showError);
