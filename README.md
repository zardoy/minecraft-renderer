# Minecraft Renderer

![Minecraft Renderer](./logo.webp)

One of the best Minecraft world rendererers implemented from scratch. Renders with WebGPU where the browser has it and with WebGL 2 everywhere else, both through Three.js. Designed for performance testing, experimentation, and integration into Minecraft clients or other use cases for game world display.

Features:

- 💡 Full-featured: hand, third-person view, entities, debug features and even more!
- ⚡️ GPU-driven WebGPU renderer, WebGL 2 renderer and WASM world meshing for the maximum performance ([how fast is WebGPU](#webgpu-renderer))
- 📦 Implemented from scratch; small bundle size and runtime footprint
- ⚙️ Easily customizable: modular architecture with Three.js API

## Implemented Features

- The world, its light and the meshing live in workers (Rust compiled to WASM), for every version from 1.8 on
- Instanced shader-cube rendering for full blocks (`GlobalBlockBuffer`, one GPU draw)
- Global legacy geometry buffer for models/stairs/slabs (merged indexed mesh, opaque + blend passes)
- Block and sky lighting, smooth lighting, and vanilla vs high-contrast (default) face shading (`vanillaLook`)
- Signs, banners, skulls, and other block-entity overlays
- Entities: players with skins & animations, mobs, items, armor, text/item display
- Day cycle, skybox, starfield, rain, fireworks
- Third-person camera, view bobbing, holding block / hand
- Optional off-thread graphics backend (render in a worker!)
- Light from the server, or calculated here when the server sends none

## WebGPU renderer

On WebGPU the graphics card decides what to draw. The whole world sits in GPU buffers, a compute shader finds the visible sections every frame, and each kind of geometry is one indirect draw call. The main thread does almost nothing per frame, however much is in view.

Measured on an Apple M5 Mac in Chrome, render distance 16 (1089 chunks), same world, same build:

|                                                | WebGPU  | WebGL 2   |
| ---------------------------------------------- | ------- | --------- |
| Main thread time per frame, turning around     | ~0.5 ms | 6.5-10 ms |
| FPS while turning around (120 Hz screen)       | 120     | 88-113    |
| Frames longer than 33 ms while the world loads | 0-4     | 498       |
| Longest frame while the world loads            | <131 ms | 451 ms    |
| Time until all chunks are on screen            | 66 s    | 114 s     |
| Memory of the block geometry                   | 157 MB  | 409 MB    |

The WebGPU numbers include its default effects (waving plants, warm colours, sun shadows). Loading: three runs on WebGPU, one on WebGL. The first frame is left out, shaders are compiled there (up to 270 ms on WebGPU).

**Which renderer is used:** `createGraphicsBackendAuto` picks WebGPU when the browser and the graphics card support it, and WebGL otherwise. Browsers on VR headsets get WebGL: VR on WebGPU is new and not tried on a headset yet. `resolveAutoBackend()` tells you the choice and the reason. To force one, use `createGraphicsBackendWebGPU` or one of the WebGL backends.

**In a worker (experimental):** `createGraphicsBackendWebGPUOffThread` runs the same WebGPU renderer in a worker with an OffscreenCanvas, off the main thread. Auto never picks it. The app has to serve `dist/webgpuWorker.js` next to the mesher workers (`bundlePrepareMesherWorkers` copies it). A single file build has to inline it as `<script id="webgpuWorker-worker-code">`, like the mesher workers.

**Browsers:** Chrome and Edge 113+, Safari 26+ (macOS and iOS). Tested on Chrome (macOS) and Safari (iOS 26).

**Automatic settings** (both renderers): the resolution goes down while the graphics card cannot keep 50 FPS and back up when it can. On WebGPU the measured GPU time decides whether it really is the graphics card. _Auto smoothness_ (experimental, off by default) caps the frame rate at 60 and lowers the render distance while the game stutters. Effects are never switched automatically, because Safari compiles shaders while the picture stands still.

**Mipmap levels** (`mipmapLevels`, 0-4, WebGPU only): far blocks read smaller versions of their textures, so surfaces do not flicker while you move. Textures with holes (leaves, plants) stay at full size.

**VR on WebGPU:** needs a browser with `XRGPUBinding` (Safari 26.2 on visionOS, experimental in Chrome and the Quest browser). Without it, but with a headset, the VR button says to switch to WebGL. It shows the world, entities, waypoints, controllers and, where the browser has HTML-in-Canvas, the HUD and menus on a panel. The hand, sun shadows and post effects are left out. Tested with an emulated Quest 3 only, not on a real headset. `?vrStandIn` in the page's address shows two eyes side by side without a headset, `?vrScale=0.25..1` sets the resolution (0.75). Not in the off-thread backend.

**Different on WebGPU:** the menu background has no `worldBlocks` style (a library option, not in the settings; V2 is shown instead), and only WebGPU has the `tunnel` and `tunnelCalm` styles (WebGL shows V2 for them). See-through faces are sorted per 16x16x16 section, not inside one.

### Browser support

The table is for the WebGL renderer, which every browser can fall back to.

**Requires WebGL 2.0.** WebGL 1 is not supported as a full-feature path (shader cubes and several block shaders need WebGL2).

| Browser              | Minimum version |
| -------------------- | --------------- |
| Chrome / Chromium    | 56+             |
| Firefox              | 51+             |
| Edge                 | 79+ (Chromium)  |
| Safari (macOS / iOS) | 15.3+           |
| Opera                | 43+             |

**Not supported:** Safari before 15.

Optional extensions (`WEBGL_multi_draw`, instanced base vertex) improve draw-call batching when present; the renderer falls back to capped multi-draw loops when they are missing.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                         AppViewer                                │
│  - Manages graphics backend lifecycle                            │
│  - Handles world view and player state                           │
│  - Coordinates between data and rendering                        │
└─────────────────────────────────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────┐
│                     GraphicsBackend (Three.js)                   │
│  - WebGPU or WebGL rendering via Three.js                        │
│  - Scene, camera, and lighting management                        │
│  - Mesher worker coordination                                    │
└─────────────────────────────────────────────────────────────────┘
                               │
          ┌────────────────────┼────────────────────┐
          ▼                    ▼                    ▼
┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
│ DocumentRenderer │  │WorldGeometryHandler│ │    StarField     │
│ - Render loop    │  │ - Chunk meshes    │  │ - Night sky      │
│ - Canvas sizing  │  │ - GPU memory      │  │ - Twinkling      │
│ - FPS tracking   │  │ - Signs/banners   │  │   effect         │
└──────────────────┘  └──────────────────┘  └──────────────────┘
```

## Core Components

### WorldView (formerly WorldDataEmitter)

Manages chunk loading/unloading and emits world events to the renderer.

```typescript
import { WorldView } from 'minecraft-renderer'

// Create world view with a world provider
const worldView = new WorldView(worldProvider, renderDistance, startPosition)

// Initialize and start loading chunks
await worldView.init(playerPosition)

// Update position (loads/unloads chunks as needed)
await worldView.updatePosition(newPosition)

// Set block and emit update
worldView.setBlockStateId(position, stateId)
```

### AppViewer

Main application entry point for integrating the renderer.

```typescript
import { AppViewer, createGraphicsBackend } from 'minecraft-renderer'

const viewer = new AppViewer({
  config: {
    sceneBackground: 'lightblue',
    fpsLimit: 60
  },
  rendererConfig: {
    enableLighting: true,
    smoothLighting: true,
    showChunkBorders: false
  }
})

// Load backend
await viewer.loadBackend(createGraphicsBackend)

// Start rendering world
await viewer.startWorld(worldProvider, renderDistance)

// Update camera each frame
viewer.updateCamera(position, yaw, pitch)
```

### Settings flow (app integration)

Renderer-owned options live in `RENDERER_DEFAULT_OPTIONS` and `RENDERER_OPTIONS_META` (`src/graphicsBackend/rendererDefaultOptions.ts`).

1. **Defaults** — spread `RENDERER_DEFAULT_OPTIONS` into your app options store (e.g. valtio `options`).
2. **Migration** — call `migrateRendererOptions(saved)` when loading persisted settings (legacy mesher/GPU keys → current renderer option names).
3. **Settings UI** — merge `RENDERER_OPTIONS_META` into your options meta; layout can stay app-owned.
4. **Menu startup** — `startMenuBackground(menuBackgroundOptionsFromStorage(options))`.
5. **Runtime sync** — after `AppViewer` + backend init, call once:
   `subscribeRendererOptions(appViewer, options, { isSafari, isCypress, onRegisterFocusHandlers })`.
   This updates `inWorldRenderingConfig`, `appViewer.config` (FPS/stats), and live menu-background controls when `currentDisplay === 'menu'`.
6. **App-only** — keep `volume` and bot/world hooks in the client (`applyRendererEnableLighting`, `applyRendererWorldViewOptions`, weather).

| Change                                  | Live update                       | Reload required                        |
| --------------------------------------- | --------------------------------- | -------------------------------------- |
| Menu V2 scene / camera / speeds         | Yes (`backend.getMenuBackground`) | Mode switch needs restart              |
| `rendererMesher` (`wasm` / `legacy-js`) | Yes — recreates mesher workers    | Chunks reload (`requiresChunksReload`) |
| `rendererWorldPerformance`              | Yes — recreates mesher workers    | Chunks reload (`requiresChunksReload`) |
| Volume                                  | App `watchValue` only             | No                                     |

Sync runs on the **main thread** only; `inWorldRenderingConfig` uses existing valtio `__syncToWorker` for off-thread backends. Do not call `subscribeRendererOptions` from mesher workers.

## How Block Rendering Works

```
World Provider → WorldView → renderer (page) → world worker → mesh workers → renderer (page) → GPU
```

1. **World provider** has the chunks (`prismarine-chunk`).
2. **WorldView** decides which chunks are needed and sends a packed copy of each one (`packColumn`), nearest first.
3. **World worker** ([`worldWorker.ts`](src/world-mesher/worldWorker.ts), one): holds the renderer's only copy of the world, blocks and light. It
   calculates the light that the server did not send, keeps it right when blocks change, and knows which sections have to be meshed again.
4. **Mesh workers** ([`meshWorker.ts`](src/world-mesher/meshWorker.ts), several): get a snapshot of one section and the blocks around it and turn
   it into geometry. They keep nothing of the world, so a worker that breaks can be replaced.
5. **The renderer** puts the geometry into the buffers of the GPU.

Rules that keep the screen right (tests: [`worldClient`](src/world-mesher/worldClient.test.ts), [`worldHost`](src/world-mesher/worldHost.test.ts),
[`world_tests.rs`](wasm-mesher/src/world_tests.rs)):

- Every section has a revision that goes up when something in it, or one block around it, changes. The newest result wins.
- A section is meshed when the light of its chunk and of the chunks around it is there.
- Sections that change together (a block on the border, the light of a torch) are shown in the same frame.
- A block that the player changed comes before everything else.

### Geometry of a section

Full blocks can be drawn as instances of one cube, everything else are quads with 4 vertices and 6 indices. What the mesher sends is
`MesherGeometryOutput` in [`shared.ts`](src/mesher-shared/shared.ts):

```typescript
interface MesherGeometryOutput {
  positions: Float32Array // x, y, z per vertex, relative to the middle of the section
  normals: Float32Array
  colors: Float32Array // tint and corner shading
  skyLights: Float32Array
  blockLights: Float32Array
  uvs: Float32Array // in the texture atlas
  indices: Uint16Array | Uint32Array
  blend?: {} // the same for what is see-through
  shaderCubes?: { words: Uint32Array; count: number } // full blocks, 4 words per face
  visibilitySet?: number // which sides see each other through the section, for hiding caves
  signs: Record<string, SignData> // and banners, heads, ...
}
```

### Light

Sky light and block light (0-15 each) stay separate until the shader, so day, night and gamma do not need new meshes. With smooth lighting
every corner gets the light of the four cells around it and is darkened by the solid blocks it touches.

## Configuration

### WorldRendererConfig

```typescript
interface WorldRendererConfig {
  // Performance
  mesherWorkers: number // Number of mesh workers

  // Rendering
  enableLighting: boolean // Enable block/sky lighting
  enableClientLight: boolean // Calculate light that the server did not send (1.17+)
  trustColumnLight: boolean // Off: calculate it even when the server sent it
  smoothLighting: boolean // Smooth light and corner shading
  dayCycle: boolean // Enable time-based sky changes
  starfield: boolean // Enable star field at night
  fov: number // Camera field of view

  // Debug
  showChunkBorders: boolean // Show chunk boundary helpers
  enableDebugOverlay: boolean // Show advanced stats
  clipWorldBelowY: number | undefined // Don't render below Y level
}
```

## Memory Management

The renderer implements several memory optimizations:

1. **CPU Array Disposal**: After GPU upload, CPU-side typed arrays are nulled
2. **Texture Caching**: Signs and banners share textures via reference counting
3. **Section Tracking**: Memory usage is tracked per section for debugging

```typescript
// Get memory usage
const { bytes, readable } = worldGeometryHandler.getMemoryUsageReadable()
console.log(`GPU Memory: ${readable}`) // e.g., "45.32 MB"
```

## Performance Tips

1. **Mesh workers**: Increase `mesherWorkers` on multi-core systems
2. **Clip World**: Use `clipWorldBelowY` to reduce geometry for surface views
3. **Disable Lighting**: Set `enableLighting: false` for faster meshing

## Development

```bash
# Install dependencies
pnpm install

# Run playground
pnpm dev

# Build library
pnpm build

# Type check
pnpm typecheck
```

## File Structure

```
src/
├── index.ts              # Main exports
├── types.ts              # TypeScript types
├── config.ts             # Default configurations
├── appViewer.ts          # Main application viewer
├── worldView.ts          # Chunk loading/events (WorldDataEmitter)
├── playerState.ts        # Player state management
├── three/                # Used by both renderers: entities, hand, sky, particles, waypoints, menu background, VR panel
│   ├── entities.ts       # Mobs, players, items on the ground
│   ├── modules/          # Optional parts of the picture: sun and moon, clouds, rain, stars, break particles
│   └── offThreadBackend.ts   # Page side of a renderer that runs in a worker
├── webgl/                # WebGL backend, nothing in three/ or webgpu/ needs it (only `graphicsBackendAuto.ts` picks between them)
│   ├── graphicsBackendSingleThread.ts    # Backend entry
│   ├── threeWorker.ts    # The same renderer in a worker, bundled to dist/threeWorker.js
│   ├── worldRendererThree.ts     # World, camera, hand, entities
│   ├── documentRenderer.ts       # Canvas and render loop
│   ├── chunkMeshManager.ts       # Chunk geometry on the GPU
│   └── shaders/          # Block materials (GLSL)
├── webgpu/               # WebGPU backend
│   ├── graphicsBackendWebGPU.ts  # Backend entry
│   ├── graphicsBackendAuto.ts    # WebGPU when supported, else WebGL
│   ├── graphicsBackendWebGPUOffThread.ts  # The same renderer in a worker (page side)
│   ├── webgpuWorker.ts           # Worker side, bundled to dist/webgpuWorker.js
│   ├── worldRendererWebGPU.ts    # World, camera, hand, entities
│   ├── documentRendererGPU.ts    # GPU buffers, passes, frame submission
│   ├── cullCompute.ts            # Visibility on the GPU
│   ├── blockEffectsGPU.ts        # Waving plants, colour grading and other optional looks of the block shaders
│   ├── sunShadowsGPU.ts          # Shadow map of the sun
│   ├── postProcessingGPU.ts      # Bloom, god rays, motion blur, vignette, FXAA
│   └── shaders/                  # Block materials (TSL)
├── world-mesher/         # The world and meshing in workers, see "How Block Rendering Works"
├── mesher-shared/        # What mesh workers and renderers both need: formats, tints, block traits
├── wasm-mesher/          # The built wasm of the Rust crate in /wasm-mesher
└── playground/           # Development environment
    ├── playground.ts     # Main playground entry
    └── playground.html   # HTML template
```

## Integration Example

```typescript
import { AppViewer, createGraphicsBackend, WorldView } from 'minecraft-renderer'
import ChunkLoader from 'prismarine-chunk'
import WorldLoader from 'prismarine-world'

// Setup world (using prismarine-world)
const World = WorldLoader('1.20.4')
const Chunk = ChunkLoader('1.20.4')
const world = new World().sync

// Create viewer
const viewer = new AppViewer()

// Provide resources (textures, models)
viewer.resourcesManager = {
  currentConfig: { version: '1.20.4' },
  currentResources: {
    blocksAtlasImage: atlasImage,
    blocksAtlasJson: atlasJson,
    blockstatesModels: modelsData,
    allReady: true
  },
  on: () => {}
}

// Load backend
await viewer.loadBackend(createGraphicsBackend)

// Start world
await viewer.startWorld(world, 4) // 4 chunk render distance

// Initialize world view
await viewer.worldView!.init(new Vec3(0, 64, 0))

// Game loop
function gameLoop() {
  viewer.updateCamera(playerPosition, playerYaw, playerPitch)
  requestAnimationFrame(gameLoop)
}
gameLoop()
```

## License

MIT
