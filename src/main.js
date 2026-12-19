import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Metrics } from './metrics.js';

const MODEL_URL = 'model/apartment.glb';
const $ = (id) => document.getElementById(id);
const isMobile = matchMedia('(pointer: coarse)').matches;

// ───────────────────────── Renderer ─────────────────────────
// Ajustes pensados para móvil: sin MSAA, sin stencil, sin sombras, sin tone mapping.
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
// Sin luces: el modelo usa KHR_materials_unlit → MeshBasicMaterial (el más barato).

const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.05, 200);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;

const metrics = new Metrics(renderer, $('metrics-list'), $('graph'));

// Raíz que se mueve/escala en AR. El modelo dentro queda con matrices estáticas.
const root = new THREE.Group();
scene.add(root);

// Corte: un único plano global. Con el corte al máximo se quita para no pagar su costo en el shader.
const cutPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
const PLANES = [cutPlane];
const NO_PLANES = [];
let maxHeight = 2.3;

let model = null;
let modelMaterials = [];
let needsRender = true;     // fuera de AR se renderiza solo cuando algo cambia
let benchUntil = 0;
let firstFrameDone = false;

// ───────────────────────── Resolución ─────────────────────────
const qualitySel = $('quality');
qualitySel.value = isMobile ? '0.85' : '1';
const resolutionScale = () => parseFloat(qualitySel.value);

function resize() {
  if (renderer.xr.isPresenting) return;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2) * resolutionScale());
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  needsRender = true;
}
addEventListener('resize', resize);
qualitySel.addEventListener('change', () => { resize(); metrics.reset(); });
resize();

controls.addEventListener('change', () => { needsRender = true; });

// ───────────────────────── Carga del modelo ─────────────────────────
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

async function loadModel() {
  const t0 = performance.now();
  const buffer = await fetchWithProgress(MODEL_URL);
  const t1 = performance.now();

  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.parseAsync(buffer, '');
  const t2 = performance.now();

  model = gltf.scene;
  model.traverse((o) => {
    // Matrices estáticas: no se recalculan cada frame
    o.matrixAutoUpdate = false;
    o.updateMatrix();
    if (o.isMesh) {
      o.material.side = THREE.FrontSide;
      modelMaterials.push(o.material);
    }
  });
  root.add(model);

  const box = new THREE.Box3().setFromObject(model);
  maxHeight = box.max.y;
  const cut = $('cut');
  cut.max = maxHeight.toFixed(2);
  cut.value = cut.max;

  // Cámara inicial: vista en diagonal desde arriba
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.x, size.z);
  camera.position.set(radius * 0.55, radius * 0.95, radius * 0.75);
  controls.target.set(0, 0, 0);
  controls.minDistance = radius * 0.2;
  controls.maxDistance = radius * 3;
  controls.update();

  // Compilar shaders antes del primer frame (con y sin plano de corte) para evitar tirones
  const t3 = performance.now();
  renderer.clippingPlanes = PLANES;
  await renderer.compileAsync(scene, camera);
  renderer.clippingPlanes = NO_PLANES;
  await renderer.compileAsync(scene, camera);
  const t4 = performance.now();

  const entry = performance.getEntriesByName(new URL(MODEL_URL, location.href).href)[0];
  metrics.setLoad('bytes', entry?.encodedBodySize || buffer.byteLength);
  metrics.setLoad('downloadMs', t1 - t0);
  metrics.setLoad('parseMs', t2 - t1);
  metrics.setLoad('compileMs', t4 - t3);

  applyCut();
  $('loading').hidden = true;
  needsRender = true;
}

// ───────────────────────── Corte y caras ─────────────────────────
function applyCut() {
  const h = parseFloat($('cut').value);
  $('cut-out').textContent = `${h.toFixed(2)} m`;
  if (h >= maxHeight - 0.001) {
    renderer.clippingPlanes = NO_PLANES;
  } else {
    root.updateMatrixWorld();
    cutPlane.constant = root.position.y + h * root.scale.y;
    renderer.clippingPlanes = PLANES;
  }
  needsRender = true;
}
$('cut').addEventListener('input', applyCut);

$('double-side').addEventListener('change', (e) => {
  for (const m of modelMaterials) { m.side = e.target.checked ? THREE.DoubleSide : THREE.FrontSide; m.needsUpdate = true; }
  metrics.reset();
  needsRender = true;
});

// ───────────────────────── Benchmark 3D ─────────────────────────
$('bench').addEventListener('click', () => {
  metrics.reset();
  controls.autoRotate = true;
  controls.autoRotateSpeed = 8;
  benchUntil = performance.now() + 10_000;
  $('bench').disabled = true;
  $('bench').textContent = 'Midiendo…';
});

function endBenchmark() {
  benchUntil = 0;
  controls.autoRotate = false;
  metrics.saveResult(`3D ${Math.round(resolutionScale() * 100)} %`);
  $('bench').disabled = false;
  $('bench').textContent = 'Benchmark 10 s';
}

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

const arScale = () => 1 / parseFloat($('ar-scale').value);

function hint(text) { $('hint').hidden = !text; $('hint').textContent = text || ''; }

async function startHitTest() {
  const viewerSpace = await xrSession.requestReferenceSpace('viewer');
  hitTestSource = await xrSession.requestHitTestSource({ space: viewerSpace });
  hint('Mueve el teléfono apuntando al piso o a una mesa… luego toca la pantalla para colocar.');
}

function stopHitTest() {
  // El hit-test es de lo más caro por frame: se apaga apenas se coloca el modelo
  hitTestSource?.cancel();
  hitTestSource = null;
  reticle.visible = false;
}

async function startAR() {
  // La escala del framebuffer solo se puede fijar ANTES de abrir la sesión
  renderer.xr.setFramebufferScaleFactor(resolutionScale());
  const ui = $('ui');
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
  root.rotation.set(0, 0, 0);
  root.scale.setScalar(arScale());
  await startHitTest();

  const layer = xrSession.renderState.baseLayer;
  metrics.setMode('AR (WebXR)', {
    escala: `res. ${Math.round(resolutionScale() * 100)} %`,
    xrResolution: layer ? `${layer.framebufferWidth}×${layer.framebufferHeight}` : undefined,
    xrFrameRate: xrSession.frameRate ?? null,
    domOverlay: xrSession.domOverlayState?.type ?? 'no',
  });
}

function onSelect() {
  if (!reticle.visible || placed) return;
  reticle.matrix.decompose(tmpPos, tmpQuat, tmpScale);
  root.position.copy(tmpPos);
  root.visible = true;
  placed = true;
  stopHitTest();
  applyCut();
  hint('');
}

function onSessionEnd() {
  stopHitTest();
  xrSession = null;
  placed = false;
  document.body.classList.remove('in-ar');
  scene.background = BG;
  root.position.set(0, 0, 0);
  root.rotation.set(0, 0, 0);
  root.scale.setScalar(1);
  root.visible = true;
  hint('');
  applyCut();
  resize();
  metrics.setMode('3D');
}

$('replace').addEventListener('click', () => { if (!xrSession) return; root.visible = false; placed = false; startHitTest(); });
$('rot-l').addEventListener('click', () => { root.rotation.y += Math.PI / 4; });
$('rot-r').addEventListener('click', () => { root.rotation.y -= Math.PI / 4; });
$('exit-ar').addEventListener('click', () => xrSession?.end());
$('ar-scale').addEventListener('change', () => {
  if (xrSession) { root.scale.setScalar(arScale()); applyCut(); }
  usdzUrl = null; // la escala cambia el USDZ de iOS
});
// Toques sobre la interfaz no deben colocar el modelo
$('ui').addEventListener('beforexrselect', (e) => {
  if (e.target.closest('button, select, input, label, .card')) e.preventDefault();
});

// ───────────────────────── AR en iOS: Quick Look (USDZ) ─────────────────────────
let usdzUrl = null;

async function openQuickLook() {
  if (!model) return;
  if (!usdzUrl) {
    const btn = $('ar-btn');
    btn.textContent = 'Generando USDZ…';
    btn.disabled = true;
    const { USDZExporter } = await import('three/addons/exporters/USDZExporter.js');
    const exportScene = new THREE.Scene();
    const group = new THREE.Group();
    group.scale.setScalar(arScale());
    exportScene.add(group);
    model.updateMatrixWorld(true);
    // Quick Look no entiende atributos cuantizados: se convierten a float32 solo para exportar
    model.traverse((o) => {
      if (!o.isMesh) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', toFloat32(o.geometry.attributes.position));
      if (o.geometry.attributes.color) g.setAttribute('color', toFloat32(o.geometry.attributes.color));
      if (o.geometry.index) g.setIndex(o.geometry.index);
      g.applyMatrix4(o.matrixWorld);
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
    btn.onclick = () => startAR().catch((err) => { hint(`No se pudo abrir AR: ${err.message}`); });
  } else if (quickLook) {
    btn.textContent = 'Ver en AR';
    btn.disabled = false;
    btn.onclick = () => openQuickLook().catch((err) => { hint(`No se pudo generar el USDZ: ${err.message}`); });
  } else {
    btn.textContent = 'AR no disponible aquí';
    btn.title = 'Abre esta página en Chrome para Android (ARCore) o en Safari de iPhone/iPad.';
  }
}

// ───────────────────────── UI de métricas ─────────────────────────
$('reset-metrics').addEventListener('click', () => metrics.reset());
$('copy-metrics').addEventListener('click', async () => {
  const json = JSON.stringify(metrics.snapshot(), null, 2);
  try { await navigator.clipboard.writeText(json); $('copy-metrics').textContent = 'Copiado ✓'; }
  catch { console.log(json); $('copy-metrics').textContent = 'Ver consola'; }
  setTimeout(() => { $('copy-metrics').textContent = 'Copiar JSON'; }, 1500);
});
$('toggle-metrics').addEventListener('click', () => {
  const body = $('metrics-body');
  body.hidden = !body.hidden;
  $('toggle-metrics').textContent = body.hidden ? '+' : '−';
});
if (isMobile) { $('metrics-body').hidden = true; $('toggle-metrics').textContent = '+'; }

// ───────────────────────── Loop ─────────────────────────
renderer.setAnimationLoop((t, frame) => {
  const now = performance.now();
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
  if (benchUntil && now >= benchUntil) endBenchmark();

  // En AR siempre se dibuja (la cámara se mueve); fuera de AR solo si algo cambió
  if (inXR || benchUntil || needsRender) {
    const c0 = performance.now();
    renderer.render(scene, camera);
    metrics.frame(t, performance.now() - c0);
    needsRender = false;
    if (!firstFrameDone && model) {
      firstFrameDone = true;
      metrics.setLoad('firstFrameMs', performance.now());
    }
  } else {
    metrics.markIdle();
  }
  metrics.tick(now);
});

setupArButton();
loadModel().catch((err) => {
  $('loading').textContent = `Error al cargar el modelo: ${err.message}`;
  console.error(err);
});
