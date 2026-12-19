# ARArch · WebAR

Visor 3D y AR en el navegador para modelos de arquitectura (un departamento en corte y un edificio),
pensado con **el rendimiento como prioridad**.

- **Android (Chrome + ARCore):** WebXR `immersive-ar` con hit-test y dom-overlay.
- **iPhone/iPad (Safari):** AR Quick Look. El `.usdz` se genera en el navegador a partir del mismo `.glb`.
- **Escritorio:** visor 3D (arrastrar para girar, rueda para zoom).

## Uso

- **Departamento / Edificio:** cambia de modelo. Cada uno se descarga solo la primera vez que se elige.
- **Escala:** slider de 1:1 a 1:1000. Muestra el tamaño que tendrá el modelo en AR (ancho × fondo × alto).
- **En AR:** apunta al piso o a una mesa y toca para colocar el modelo.
  - **1 dedo:** horizontal gira el modelo, vertical lo inclina.
  - **2 dedos:** pellizcar cambia la escala, y el slider la sigue.
  - **Reubicar:** vuelve a buscar una superficie y restablece el giro.
- **Iconos de departamentos (edificio):** toca o haz click en un ícono para ver la ficha (precio UF, superficie útil,
  terraza, total, UF/m², orientación, estado). El color del ícono indica el estado: verde disponible, naranjo reservado,
  gris vendido. Tocar fuera de un ícono cierra la ficha.

## Datos de los departamentos

`data/unidades.json` (**datos ficticios de ejemplo**). Cada unidad tiene `id`, `piso`, `dormitorios`, `banos`,
`superficieUtil`, `terraza`, `orientacion`, `precioUF`, `estado` (`disponible` / `reservado` / `vendido`) y `posicion`:
el punto `[x, y, z]` en metros donde va el ícono, en coordenadas de `model/building.glb` (piso en Y=0, losas cada 3,3 m:
el piso N está entre `0,99 + 3,3·(N−1)` y `+3,3`). La superficie total y la UF/m² se calculan solas.

Rendimiento de los iconos: todos son **un solo `THREE.Points` (1 draw call)**, el ícono se dibuja en el shader
(sin texturas) y la selección se hace proyectando los puntos a la pantalla; solo al tocar se hace un raycast contra el
edificio para ignorar iconos tapados. El JSON se descarga en paralelo con el modelo y solo cuando se elige el edificio.

## Publicar

WebXR exige HTTPS. Sin paso de build: es HTML + módulos ES, y three.js se carga desde jsDelivr con versión fija (0.187.0).

- **GitHub Pages:** solo con repo público, o privado con GitHub Pro. *Settings → Pages → Deploy from a branch →* `main` / `(root)`.
- **Repo privado gratis:** Cloudflare Pages o Netlify. Conecta el repo, deja el comando de build vacío y el directorio de salida en `/`.

## Probar en local

```bash
npm install
npm run serve          # http://localhost:8080
```

Para probar AR en un Android conectado por USB, abre `chrome://inspect` → *Port forwarding* `8080 → localhost:8080`
y en el teléfono entra a `http://localhost:8080` (localhost cuenta como contexto seguro).

## Los modelos

| | Original | Optimizado |
|---|---|---|
| Departamento | 18,3 MB · 3 texturas (unos 134 MB de VRAM) · 10 draw calls | **655 KB · 0 texturas · 1 draw call** |
| Edificio | 12 MB · 9 texturas · 521 mallas | **512 KB · 0 texturas · 1 draw call** |

Ambos usan material **unlit** (`KHR_materials_unlit` → `MeshBasicMaterial`, sin luces), atributos cuantizados
(posición int16, color uint8) y compresión `EXT_meshopt_compression`.

Regenerar: `npm run build:model` (los dos), `npm run build:model -- building` (uno) o `npm run build:model -- apartment --con-muebles`.

`tools/build-model.mjs`, para cada modelo:
- **Departamento:** la iluminación ya venía horneada en una textura, así que **se copia el color de la textura a cada vértice**. Se quitan los nodos de decoración separados.
- **Edificio:** tiene texturas repetitivas sin luz. Se usa **el color promedio de cada textura** por material, y se **hornea en los vértices una luz simple** (sol + cielo) según la orientación de cada cara. El vidrio casi invisible (alpha < 0.3) se elimina, y el resto queda opaco: no hay transparencias.
- Luego une todo en una malla, centra el modelo (piso en Y=0), lo cuantiza y lo comprime.

Para ver qué contiene un `.glb`: `npx gltf-transform inspect model/building.glb`.

> **Ojo:** en el departamento gran parte del mobiliario viene **fundido en la malla principal** del archivo original,
> así que el script no lo puede separar. Para un layout sin muebles hay que borrarlos en Blender y volver a correr el build.

## Optimizaciones a nivel de librería (src/main.js)

- `WebGLRenderer`: `antialias:false`, `stencil:false`, `powerPreference:'high-performance'`, sin sombras, sin tone mapping.
- **Sin luces**: material unlit (el shader más barato de three.js).
- **Render bajo demanda** fuera de AR: solo se dibuja cuando la cámara cambia (ahorra batería y temperatura).
- Matrices estáticas (`matrixAutoUpdate = false`) en los modelos; el giro se aplica a un solo grupo pivote.
- `FrontSide` (sin caras dobles).
- **Shaders precompilados** (`compileAsync`) antes de mostrar cada modelo: no hay tirón al cambiar de modelo ni al entrar en AR.
- WebXR: solo `hit-test` (+ `dom-overlay` opcional). Nada de `depth-sensing`, `light-estimation` ni `camera-access`.
- **El hit-test se cancela al colocar el modelo** (`hitTestSource.cancel()`).
- Descarga en paralelo: `<link rel="preload">` del modelo inicial y `modulepreload` de three.js. El otro modelo se descarga solo si se elige.
- Decoder meshopt (unos 20 KB) en vez de Draco (unos 300 KB de WASM).
- `USDZExporter` y el panel de métricas se cargan solo cuando se usan (import dinámico).
- Iconos de departamentos: 1 draw call para todos, sin texturas, selección en espacio de pantalla.
- Sin `backdrop-filter` en la UI (el blur cuesta GPU cada frame dentro de AR).

## Métricas (opcional)

Agrega **`?stats`** a la URL (por ejemplo `https://…/ARArch/?stats`) para ver FPS, tiempo de frame (promedio, p95, máximo),
frames lentos, CPU de render, draw calls, triángulos, resolución, tiempos de carga de cada modelo y GPU.
Sin `?stats` el módulo no se descarga y no cuesta nada.

## Limitaciones conocidas

- **iOS:** Quick Look renderiza con RealityKit. Los colores por vértice se exportan como `primvars:displayColor`, pero **no está
  probado en iPhone** que Quick Look los muestre; si se ve blanco, la alternativa es exportar un `.usdz` con textura solo para iOS.
  Los gestos de Quick Look son los del sistema (no los de esta página), y los iconos de departamentos no aparecen en Quick Look.
- Los gestos de giro en AR requieren `dom-overlay` (Chrome Android lo soporta).
