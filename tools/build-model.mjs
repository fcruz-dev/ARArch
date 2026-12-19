// Convierte los modelos originales al formato óptimo para web/AR:
//   - sin texturas: el color queda en los vértices (COLOR_0)
//   - un solo material unlit (KHR_materials_unlit -> MeshBasicMaterial en three.js)
//   - sin normales ni UVs (unlit no las usa)
//   - todo unido en una malla = 1 draw call
//   - sin transparencias (más baratas de dibujar y sin problemas de orden)
//   - cuantización (KHR_mesh_quantization) + compresión meshopt (EXT_meshopt_compression)
//   - centrado en X/Z, piso en Y=0
//
// Uso: npm run build:model                 (todos)
//      npm run build:model -- apartment    (uno)
//      npm run build:model -- apartment --con-muebles

import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRMaterialsUnlit, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { flatten, join, weld, dedup, prune, center, quantize, reorder, normals } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { statSync } from 'node:fs';

const MODELS = {
  // Departamento: la iluminación ya viene horneada en una textura → se copia vértice a vértice.
  apartment: {
    input: 'model/apartment.original.glb',
    output: 'model/apartment.glb',
    color: 'texture-per-vertex',
    bakeLighting: false,
    removeNodes: ['cortina', 'moveis', 'luz ripado', 'luz parede', 'espelho', 'vidro escuro', 'vidro', 'plantas', 'metais'],
  },
  // Edificio: texturas repetitivas sin luz horneada → color promedio por material + luz simple horneada en vértices.
  building: {
    input: 'model/building.original.glb',
    output: 'model/building.glb',
    color: 'texture-average',
    bakeLighting: true,
    removeNodes: [],
  },
};

const args = process.argv.slice(2);
const KEEP_FURNITURE = args.includes('--con-muebles');
const names = args.filter((a) => !a.startsWith('--'));
const selected = names.length ? names : Object.keys(MODELS);

await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.encoder': MeshoptEncoder });


// ───────────────────────── Utilidades de color ─────────────────────────
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

const decodedCache = new Map();
function decode(texture) {
  if (decodedCache.has(texture)) return decodedCache.get(texture);
  const bytes = Buffer.from(texture.getImage());
  const img = texture.getMimeType() === 'image/png'
    ? PNG.sync.read(bytes)
    : jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 1024 });
  const out = { width: img.width, height: img.height, data: img.data };
  decodedCache.set(texture, out);
  return out;
}

// Promedio 5×5 alrededor de la UV (evita ruido de un solo píxel), en espacio lineal
function sample(img, u, v, out) {
  u -= Math.floor(u); v -= Math.floor(v);
  const cx = Math.round(u * (img.width - 1)), cy = Math.round(v * (img.height - 1));
  let r = 0, g = 0, b = 0, n = 0;
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const x = Math.min(img.width - 1, Math.max(0, cx + dx));
    const y = Math.min(img.height - 1, Math.max(0, cy + dy));
    const i = (y * img.width + x) * 4;
    r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
  }
  out[0] = srgbToLinear(r / n / 255); out[1] = srgbToLinear(g / n / 255); out[2] = srgbToLinear(b / n / 255);
  return out;
}

const averageCache = new Map();
function averageColor(texture) {
  if (averageCache.has(texture)) return averageCache.get(texture);
  const img = decode(texture);
  let r = 0, g = 0, b = 0;
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    r += srgbToLinear(img.data[i * 4] / 255);
    g += srgbToLinear(img.data[i * 4 + 1] / 255);
    b += srgbToLinear(img.data[i * 4 + 2] / 255);
  }
  const out = [r / n, g / n, b / n];
  averageCache.set(texture, out);
  return out;
}

// Color base y textura, sea material metal/rough o specular/glossiness (Sketchfab)
function baseColorOf(mat) {
  if (!mat) return { factor: [1, 1, 1, 1], texture: null, texCoord: 0 };
  const sg = mat.getExtension('KHR_materials_pbrSpecularGlossiness');
  if (sg) {
    return { factor: sg.getDiffuseFactor(), texture: sg.getDiffuseTexture(), texCoord: sg.getDiffuseTextureInfo()?.getTexCoord() ?? 0 };
  }
  return { factor: mat.getBaseColorFactor(), texture: mat.getBaseColorTexture(), texCoord: mat.getBaseColorTextureInfo()?.getTexCoord() ?? 0 };
}

// Luz simple horneada: sol + cielo. Gratis en tiempo real (el material sigue siendo unlit).
const SUN = (() => { const v = [0.45, 0.8, 0.35]; const l = Math.hypot(...v); return v.map((x) => x / l); })();
function lightFromNormal(nx, ny, nz) {
  const sun = Math.max(0, nx * SUN[0] + ny * SUN[1] + nz * SUN[2]);
  const sky = 0.5 + 0.5 * ny;
  return 0.42 + 0.4 * sun + 0.18 * sky;
}

// ───────────────────────── Conversión ─────────────────────────
async function build(name, cfg) {
  const t0 = performance.now();
  decodedCache.clear(); averageCache.clear();
  const doc = await io.read(cfg.input);
  const root = doc.getRoot();
  const buffer = root.listBuffers()[0];

  if (!KEEP_FURNITURE) {
    for (const node of root.listNodes()) if (cfg.removeNodes.includes(node.getName())) node.dispose();
  }

  const unlitExt = doc.createExtension(KHRMaterialsUnlit);
  const material = doc.createMaterial('layout')
    .setBaseColorFactor([1, 1, 1, 1])
    .setMetallicFactor(0).setRoughnessFactor(1)
    .setExtension('KHR_materials_unlit', unlitExt.createUnlit());

  const rgb = [0, 0, 0], uv = [0, 0];
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const { factor, texture, texCoord } = baseColorOf(prim.getMaterial());

      // Casi invisible (alpha < 0.3): se elimina en vez de pagar una transparencia
      if (factor[3] < 0.3) { prim.dispose(); continue; }

      const pos = prim.getAttribute('POSITION');
      const count = pos.getCount();
      const colors = new Float32Array(count * 3);

      if (cfg.color === 'texture-per-vertex' && texture && prim.getAttribute(`TEXCOORD_${texCoord}`)) {
        const uvAttr = prim.getAttribute(`TEXCOORD_${texCoord}`);
        const img = decode(texture);
        for (let i = 0; i < count; i++) {
          uvAttr.getElement(i, uv); sample(img, uv[0], uv[1], rgb);
          colors[i * 3] = rgb[0] * factor[0]; colors[i * 3 + 1] = rgb[1] * factor[1]; colors[i * 3 + 2] = rgb[2] * factor[2];
        }
      } else {
        const avg = texture ? averageColor(texture) : [1, 1, 1];
        const c = [avg[0] * factor[0], avg[1] * factor[1], avg[2] * factor[2]];
        for (let i = 0; i < count; i++) colors.set(c, i * 3);
      }

      const keep = cfg.bakeLighting ? ['POSITION', 'NORMAL'] : ['POSITION'];
      for (const sem of prim.listSemantics()) if (!keep.includes(sem)) prim.setAttribute(sem, null);
      prim.setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setArray(colors).setBuffer(buffer));
      prim.setMaterial(material);
    }
  }

  for (const t of root.listTextures()) t.dispose();
  for (const m of root.listMaterials()) if (m !== material) m.dispose();
  for (const ext of root.listExtensionsUsed()) {
    if (!['KHR_materials_unlit'].includes(ext.extensionName)) ext.dispose();
  }

  if (cfg.bakeLighting) await doc.transform(normals({ overwrite: false }));
  // keepAttributes: prune() borraría las normales (el material unlit no las usa) y aún se necesitan para hornear la luz
  await doc.transform(prune({ keepAttributes: true }), dedup(), flatten());

  // Luz horneada ANTES de unir: cada nodo usa su orientación en el mundo.
  // Una malla compartida por varios nodos recibe una copia por nodo (cada copia queda iluminada distinto).
  if (cfg.bakeLighting) {
    const n = [0, 0, 0], c = [0, 0, 0];
    for (const node of root.listNodes()) {
      const mesh = node.getMesh();
      if (!mesh) continue;
      const nm = normalMatrix(node.getWorldMatrix());
      const baked = doc.createMesh(mesh.getName());
      for (const prim of mesh.listPrimitives()) {
        const normal = prim.getAttribute('NORMAL');
        const color = prim.getAttribute('COLOR_0');
        const out = new Float32Array(color.getCount() * 3);
        for (let i = 0; i < color.getCount(); i++) {
          normal.getElement(i, n); color.getElement(i, c);
          const wx = nm[0] * n[0] + nm[3] * n[1] + nm[6] * n[2];
          const wy = nm[1] * n[0] + nm[4] * n[1] + nm[7] * n[2];
          const wz = nm[2] * n[0] + nm[5] * n[1] + nm[8] * n[2];
          const len = Math.hypot(wx, wy, wz) || 1;
          const l = lightFromNormal(wx / len, wy / len, wz / len);
          out[i * 3] = c[0] * l; out[i * 3 + 1] = c[1] * l; out[i * 3 + 2] = c[2] * l;
        }
        const copy = prim.clone();
        copy.setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setArray(out).setBuffer(buffer));
        copy.setAttribute('NORMAL', null);
        baked.addPrimitive(copy);
      }
      node.setMesh(baked);
    }
  }

  await doc.transform(prune(), join({ keepNamed: false }));

  await doc.transform(
    weld(),
    center({ pivot: 'below' }),
    prune(),
    reorder({ encoder: MeshoptEncoder, target: 'size' }),
    quantize({ quantizePosition: 14, quantizeColor: 8 }),
  );
  doc.createExtension(EXTMeshoptCompression).setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });

  await io.write(cfg.output, doc);

  const kb = (f) => (statSync(f).size / 1024).toFixed(1) + ' KB';
  let verts = 0, tris = 0, prims = 0;
  for (const m of root.listMeshes()) for (const p of m.listPrimitives()) {
    prims++; verts += p.getAttribute('POSITION').getCount();
    tris += (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3;
  }
  console.log(`\n[${name}] ${cfg.input} ${kb(cfg.input)} → ${cfg.output} ${kb(cfg.output)}`);
  console.log(`  draw calls: ${prims} | vértices: ${verts} | triángulos: ${tris} | texturas: ${root.listTextures().length}`);
  console.log(`  tiempo: ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

// ───────────────────────── Ejecutar ─────────────────────────
for (const name of selected) {
  if (!MODELS[name]) throw new Error(`Modelo desconocido: ${name}. Opciones: ${Object.keys(MODELS).join(', ')}`);
  await build(name, MODELS[name]);
}

// Matriz de normales (inversa transpuesta del 3×3 de la matriz de mundo, column-major)
function normalMatrix(m) {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C || 1;
  // inversa transpuesta = cofactores / det
  return [
    A / det, B / det, C / det,
    -(b * i - c * h) / det, (a * i - c * g) / det, -(a * h - b * g) / det,
    (b * f - c * e) / det, -(a * f - c * d) / det, (a * e - b * d) / det,
  ];
}
