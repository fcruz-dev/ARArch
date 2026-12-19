// Convierte model/apartment.original.glb al formato óptimo para web/AR:
//   - sin texturas: el color de la textura se pasa a colores por vértice
//   - sin muebles (moveis, plantas, cortina, metais, vidrios, espejo, luces)
//   - un solo material unlit (KHR_materials_unlit -> MeshBasicMaterial en three.js)
//   - sin normales ni UVs (unlit no las usa)
//   - todo unido en una malla = 1 draw call
//   - cuantización (KHR_mesh_quantization) + compresión meshopt (EXT_meshopt_compression)
//   - centrado en X/Z, piso en Y=0
//
// Uso: npm run build:model            (sin muebles)
//      npm run build:model -- --con-muebles

import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRMaterialsUnlit, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { flatten, join, weld, dedup, prune, center, quantize, reorder } from '@gltf-transform/functions';
import { MeshoptEncoder } from 'meshoptimizer';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { statSync } from 'node:fs';

const INPUT = 'model/apartment.original.glb';
const OUTPUT = 'model/apartment.glb';
const KEEP_FURNITURE = process.argv.includes('--con-muebles');
// Nodos que son mobiliario/decoración (no layout)
const FURNITURE = ['cortina', 'moveis', 'luz ripado', 'luz parede', 'espelho', 'vidro escuro', 'vidro', 'plantas', 'metais'];

await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ 'meshopt.encoder': MeshoptEncoder });

const t0 = performance.now();
const doc = await io.read(INPUT);
const root = doc.getRoot();

// 1. Quitar muebles
if (!KEEP_FURNITURE) {
  for (const node of root.listNodes()) {
    if (FURNITURE.includes(node.getName())) node.dispose();
  }
}

// 2. Decodificar texturas una sola vez
const decoded = new Map();
function decode(texture) {
  if (decoded.has(texture)) return decoded.get(texture);
  const bytes = Buffer.from(texture.getImage());
  const img = texture.getMimeType() === 'image/png'
    ? PNG.sync.read(bytes)
    : jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 1024 });
  const out = { width: img.width, height: img.height, data: img.data };
  decoded.set(texture, out);
  return out;
}

// Muestra con un filtro de caja 5x5 (evita ruido/aliasing de un solo píxel) y pasa de sRGB a lineal
const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
function sample(img, u, v, out) {
  u = u - Math.floor(u); v = v - Math.floor(v);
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

// 3. Pasar color (textura x factor) a COLOR_0 en cada primitiva
const unlitExt = doc.createExtension(KHRMaterialsUnlit);
const material = doc.createMaterial('layout')
  .setBaseColorFactor([1, 1, 1, 1])
  .setMetallicFactor(0).setRoughnessFactor(1)
  .setDoubleSided(true) // el modelo original usa caras dobles en muros; ver README
  .setExtension('KHR_materials_unlit', unlitExt.createUnlit());

const rgb = [0, 0, 0], uv = [0, 0];
for (const mesh of root.listMeshes()) {
  for (const prim of mesh.listPrimitives()) {
    const mat = prim.getMaterial();
    const factor = mat ? mat.getBaseColorFactor() : [1, 1, 1, 1];
    const texInfo = mat?.getBaseColorTextureInfo();
    const tex = mat?.getBaseColorTexture();
    const uvAttr = texInfo ? prim.getAttribute(`TEXCOORD_${texInfo.getTexCoord()}`) : null;
    const pos = prim.getAttribute('POSITION');
    const count = pos.getCount();
    const colors = new Float32Array(count * 3);
    const img = tex && uvAttr ? decode(tex) : null;
    for (let i = 0; i < count; i++) {
      if (img) { uvAttr.getElement(i, uv); sample(img, uv[0], uv[1], rgb); }
      else { rgb[0] = rgb[1] = rgb[2] = 1; }
      colors[i * 3] = rgb[0] * factor[0];
      colors[i * 3 + 1] = rgb[1] * factor[1];
      colors[i * 3 + 2] = rgb[2] * factor[2];
    }
    const colorAcc = doc.createAccessor().setType('VEC3').setArray(colors).setBuffer(root.listBuffers()[0]);
    for (const sem of prim.listSemantics()) {
      if (sem !== 'POSITION') prim.setAttribute(sem, null); // fuera NORMAL, UVs y COLOR_0 viejo
    }
    prim.setAttribute('COLOR_0', colorAcc);
    prim.setMaterial(material);
  }
}

// 4. Limpiar texturas/materiales viejos y extensiones que ya no se usan
for (const t of root.listTextures()) t.dispose();
for (const m of root.listMaterials()) if (m !== material) m.dispose();
for (const ext of root.listExtensionsUsed()) {
  if (['KHR_materials_ior', 'KHR_texture_transform'].includes(ext.extensionName)) ext.dispose();
}

// 5. Optimizar: una malla, sin duplicados, centrada, cuantizada y comprimida
await doc.transform(
  prune(),
  dedup(),
  flatten(),
  join({ keepNamed: false }),
  weld(),
  center({ pivot: 'below' }),
  prune(),
  reorder({ encoder: MeshoptEncoder, target: 'size' }),
  quantize({ quantizePosition: 14, quantizeColor: 8 }),
);
doc.createExtension(EXTMeshoptCompression).setRequired(true)
  .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.QUANTIZE });

await io.write(OUTPUT, doc);

// Resumen
const kb = f => (statSync(f).size / 1024).toFixed(1) + ' KB';
let verts = 0, tris = 0, prims = 0;
for (const m of root.listMeshes()) for (const p of m.listPrimitives()) {
  prims++; verts += p.getAttribute('POSITION').getCount();
  tris += (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3;
}
console.log(`Entrada : ${INPUT}  ${kb(INPUT)}`);
console.log(`Salida  : ${OUTPUT}  ${kb(OUTPUT)}`);
console.log(`Muebles : ${KEEP_FURNITURE ? 'incluidos' : 'quitados'}`);
console.log(`Primitivas (draw calls): ${prims} | vértices: ${verts} | triángulos: ${tris}`);
console.log(`Texturas: ${root.listTextures().length} | materiales: ${root.listMaterials().length}`);
console.log(`Tiempo  : ${((performance.now() - t0) / 1000).toFixed(1)} s`);
