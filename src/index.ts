/**
 * Minecraft Renderer
 *
 * A modular Minecraft world renderer with Three.js WebGL backend.
 *
 * ## Quick Start
 *
 * ```typescript
 * import { AppViewer, createGraphicsBackend } from 'minecraft-renderer'
 * import { WorldView } from 'minecraft-renderer'
 *
 * // Create viewer
 * const viewer = new AppViewer()
 *
 * // Load backend
 * await viewer.loadBackend(createGraphicsBackend)
 *
 * // Start world
 * await viewer.startWorld(world, renderDistance)
 * ```
 *
 * ## Architecture
 *
 * The renderer is split into several modules:
 *
 * - **Core**: Types, configuration, player state, world view
 * - **Three.js Backend**: WebGL rendering using Three.js
 * - **Playground**: Testing and development environment
 */

// ============================================================================
// Graphics Backend (Core)
// ============================================================================
export * from './graphicsBackend'

// ============================================================================
// World View
// ============================================================================
export { WorldView, WorldViewWorker, chunkPos, sectionPos, delayedIterator } from './worldView'
export type { WorldProvider } from './worldView'

// ============================================================================
// Player State
// ============================================================================
export { getInitialPlayerState, getPlayerStateUtils, getInitialPlayerStateRenderer } from './playerState/playerState'

// ============================================================================
// Resource Manager
// ============================================================================
export { ResourcesManager, LoadedResourcesTransferrable } from './resourcesManager'

// ============================================================================
// Three.js Backend (re-exported for convenience)
// ============================================================================
export { createGraphicsBackendSingleThread } from './webgl/graphicsBackendSingleThread'
export { createGraphicsBackendOffThread } from './webgl/graphicsBackendOffThread'

// ============================================================================
// WebGPU Backend (GPU-driven: compute culling + indirect draws)
// ============================================================================
// `createGraphicsBackendAuto` is the recommended default: it uses WebGPU where available
// and falls back to three.js/WebGL otherwise.
//
//   import { AppViewer, createGraphicsBackendAuto } from 'minecraft-renderer'
//   await viewer.loadBackend(createGraphicsBackendAuto)
//
// Opt-in geometry beyond full blocks, via `rendererSpecificSettings`:
//   { enableLegacyGeometry: true }  // stairs, slabs, fences, models
//   { enableTransparency: true }    // water, glass, ice
export { createGraphicsBackendAuto, resolveAutoBackend, getAutoBackendChoice } from './webgpu/graphicsBackendAuto'
export type { AutoBackendChoice } from './webgpu/graphicsBackendAuto'
export { createGraphicsBackendWebGPU, WebGPUBackend } from './webgpu/graphicsBackendWebGPU'
export { createGraphicsBackendWebGPUOffThread } from './webgpu/graphicsBackendWebGPUOffThread'
export { detectWebGpuSupport, maxFacesForLimits } from './webgpu/capabilities'
export type { WebGpuSupport, WebGpuLimitsReport } from './webgpu/capabilities'
export { DocumentRendererGPU } from './webgpu/documentRendererGPU'
export type { FrameStats as WebGpuFrameStats } from './webgpu/documentRendererGPU'
export { WorldRendererWebGPU } from './webgpu/worldRendererWebGPU'
export { GlobalBlockBufferGPU } from './webgpu/globalBlockBufferGPU'
export { GlobalLegacyBufferGPU } from './webgpu/globalLegacyBufferGPU'

export { DocumentRenderer } from './webgl/documentRenderer'
export { addCanvasForWorker } from './three/pageCanvas'
export { isWebWorker } from './lib/simpleUtils'
export { MC_RENDERER_DEBUG_OVERLAY_CLASS } from './lib/ui/newStats'

// Main-menu background (title screen backdrop)
export type {
  MenuBackgroundMode,
  MenuBackgroundOptions,
  MenuBackgroundView,
  V2SceneId,
  V2CameraId,
  V2MenuBackgroundOptions,
  MinecraftBlockGroupId
} from './three/menuBackground'
export { MenuBackgroundRenderer } from './webgl/menuBackground/renderer'
export { WorldBlocksMenuBackground } from './webgl/menuBackground/worldBlocks'
export {
  ClassicMenuBackground,
  V2MenuBackground,
  MENU_BACKGROUND_MC_VERSION,
  V2_SCENE_IDS,
  V2_CAMERA_IDS,
  V2_SCENE_LABELS,
  V2_CAMERA_LABELS,
  MINECRAFT_BLOCK_GROUPS,
  MINECRAFT_BLOCK_GROUP_IDS,
  MINECRAFT_BLOCK_GROUP_LABELS,
  RENDERER_DEFAULT_OPTIONS,
  RENDERER_OPTIONS_META,
  RENDERER_RENDER_GUI_SECTIONS,
  RENDERER_EFFECT_OPTION_KEYS,
  RENDERER_PERFORMANCE_LEVEL_LABELS,
  RENDERER_PERFORMANCE_NOTE,
  rendererOptionPerformanceLevel,
  RENDERER_VISUAL_PROFILES,
  detectVisualProfile,
  MENU_BACKGROUND_OPTION_DEFAULTS,
  MENU_BACKGROUND_MOTION_DEFAULTS,
  menuBackgroundSpeedToMultiplier
} from './three/menuBackground'
export type {
  RendererDefaultOptionKey,
  RendererEffectOptionKey,
  RendererEffectOptions,
  RendererOptionPerformance,
  RendererPerformanceLevel,
  RendererOptionMeta,
  RendererVisualProfileId
} from './three/menuBackground'

// F3 debug overlay: lighting mode and light at a position (`world.getLightingDebugInfo(x, y, z)`)
export { formatLightingLine, lightingModeLabel, resolveLightingMode } from './lighting/lightingDebugInfo'
export type { LightingDebugInfo, LightingMode } from './lighting/lightingDebugInfo'
