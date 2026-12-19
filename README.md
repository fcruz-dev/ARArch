# Departamento · WebAR

Demo WebAR de un departamento en corte (sin techo), pensado con **el rendimiento como prioridad**.
Visor 3D + AR en el navegador con un panel de métricas en vivo.

- **Android (Chrome + ARCore):** WebXR `immersive-ar` con hit-test y dom-overlay.
- **iPhone/iPad (Safari):** AR Quick Look. El `.usdz` se genera en el navegador a partir del mismo `.glb`.
- **Escritorio:** visor 3D con benchmark.

## Publicar en GitHub Pages

1. Sube el repo a GitHub.
2. *Settings → Pages → Deploy from a branch →* `main` / `/ (root)`.
3. Abre `https://<usuario>.github.io/<repo>/` en el teléfono. WebXR exige HTTPS, y GitHub Pages ya lo da.

No hay paso de build: es HTML + módulos ES, y three.js se carga desde jsDelivr con versión fija (0.187.0).

## Probar en local

```bash
npm install
npm run serve          # http://localhost:8080
```

Para probar AR en un Android conectado por USB sin HTTPS, abre `chrome://inspect` → *Port forwarding* `8080 → localhost:8080`
y en el teléfono entra a `http://localhost:8080` (localhost cuenta como contexto seguro).

## El modelo

| | Original (`apartment.original.glb`) | Optimizado (`apartment.glb`) |
|---|---|---|
| Tamaño | 18,3 MB | **655 KB** |
| Texturas | 3 (4096² + 2 × 2048²), unos 134 MB de VRAM | **0** |
| Draw calls | 10 | **1** |
| Material | PBR (Standard) | **Unlit** (`KHR_materials_unlit` → `MeshBasicMaterial`) |
| Atributos | float32: posición, normal, color, 2 UV | posición int16 + color uint8 (cuantizados) |
| Compresión | — | `EXT_meshopt_compression` |

Regenerar el optimizado: `npm run build:model` (o `npm run build:model -- --con-muebles`).

`tools/build-model.mjs`:
1. Quita los nodos de decoración (`moveis`, `plantas`, `cortina`, `metais`, `vidro`, `espelho`, luces).
2. **Pasa el color de la textura a colores por vértice** (promedio 5×5 en cada UV). La iluminación ya venía horneada en la textura, así que el material puede ser unlit: sin luces ni normales.
3. Une todo en una malla, centra el modelo (piso en Y=0), lo cuantiza y lo comprime con meshopt.

Para ver qué contiene un `.glb`: `npx gltf-transform inspect model/apartment.glb`.

> **Ojo:** gran parte del mobiliario (mesa, sillas, cocina, sofá, sanitarios) viene **fundido en la malla principal**
> (`rendertotexture`) del archivo original, así que el script no lo puede separar. Para un layout sin muebles hay que
> borrarlos en Blender (o exportar sin ellos) y volver a correr `npm run build:model`. Con menos geometría bajan además
> los triángulos (hoy 117 760).

## Optimizaciones a nivel de librería (src/main.js)

- `WebGLRenderer`: `antialias:false`, `stencil:false`, `powerPreference:'high-performance'`, sin sombras, sin tone mapping.
- **Sin luces**: material unlit (el shader más barato de three.js).
- **Render bajo demanda** fuera de AR: solo se dibuja cuando la cámara o la UI cambian (ahorra batería y temperatura).
- Matrices estáticas (`matrixAutoUpdate = false`) en el modelo.
- `FrontSide` por defecto; *Caras dobles* existe solo para comparar el costo.
- **Corte con un único plano global** (`renderer.clippingPlanes`), que se quita del shader cuando el corte está al máximo.
- **Shaders precompilados** (`compileAsync`) con y sin plano de corte antes del primer frame: no hay tirones al mover el slider ni al entrar en AR.
- WebXR: solo `hit-test` (+ `dom-overlay` opcional). Nada de `depth-sensing`, `light-estimation` ni `camera-access`.
- **El hit-test se cancela al colocar el modelo** (`hitTestSource.cancel()`).
- Resolución elegible (`setPixelRatio` en 3D / `setFramebufferScaleFactor` en AR, que solo se puede fijar antes de abrir la sesión).
- Descarga en paralelo: `<link rel="preload">` del `.glb` y `modulepreload` de three.js.
- Decoder meshopt (unos 20 KB) en vez de Draco (unos 300 KB de WASM).
- `USDZExporter` se carga solo en iOS al pulsar el botón (import dinámico).
- Sin `backdrop-filter` en la UI (el blur cuesta GPU cada frame dentro de AR).

## Métricas (src/metrics.js)

Buffer fijo de 240 frames (sin asignaciones por frame); el panel se actualiza a 4 Hz.

| Métrica | Qué es |
|---|---|
| FPS / Frame prom · p95 · máx | Intervalo entre frames renderizados |
| Hz objetivo | Tasa de refresco detectada (en AR Android suele ser 30 o 60, la fija ARCore) |
| Frames lentos | Frames que tardaron más de 1,5× el presupuesto (tirones) |
| CPU render | Tiempo de CPU de `renderer.render()` |
| Draw calls / Triángulos / Programas | `renderer.info` |
| Resolución | Tamaño real del framebuffer (en AR, el de la capa XR) |
| Descarga / Decodificación / Compilar shaders / Primer frame | Tiempos de carga |
| Memoria JS | `performance.memory` (solo Chrome) |

- **Benchmark 10 s**: rota la cámara 10 s con render continuo y guarda el resultado.
- **Copiar JSON**: copia todas las métricas, el dispositivo y la GPU para comparar entre teléfonos.

Mide siempre en el teléfono real, con la pantalla visible (las pestañas ocultas bajan a 30 fps o menos).

## Limitaciones conocidas

- **iOS:** Quick Look renderiza con RealityKit. Los colores por vértice se exportan como `primvars:displayColor`, pero **no está
  probado en iPhone** que Quick Look los muestre; si se ve blanco, la alternativa es exportar un `.usdz` con textura desde
  Reality Converter o Blender solo para iOS. El USDZ (unos 13 MB sin comprimir) se genera en el teléfono al pulsar el botón.
- En AR la UI flotante requiere `dom-overlay` (Chrome Android lo soporta).
