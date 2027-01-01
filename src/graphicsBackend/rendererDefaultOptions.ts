import {
  V2_CAMERA_IDS,
  V2_CAMERA_LABELS,
  V2_SCENE_IDS,
  V2_SCENE_LABELS,
  MINECRAFT_BLOCK_GROUP_IDS,
  MINECRAFT_BLOCK_GROUP_LABELS
} from '../three/menuBackground/v2Meta'
import { MENU_BACKGROUND_OPTION_DEFAULTS } from '../three/menuBackground/config'
import type { RendererGpuPreference } from '../three/menuBackground/gpuPreference'
import { detectGpuRenderer, isWeakMobileGpu, weakGpuDefaults } from './gpuTier'

export type RendererPerformanceLevel = 'free' | 'light' | 'moderate' | 'heavy'

export const RENDERER_PERFORMANCE_LEVEL_LABELS: Record<RendererPerformanceLevel, string> = {
  free: 'Free',
  light: 'Light',
  moderate: 'Moderate',
  heavy: 'Heavy'
}

export type RendererOptionPerformance = {
  /** What it costs when turned on. Also shown while it is off, so the cost is visible before enabling it. */
  level: RendererPerformanceLevel
  /** Why it costs that, shown after the level word. Short: it is two lines in a small panel. */
  note: string
  /** Cost of a specific choice that differs from `level` (soft sun shadows). Keys are option values. */
  levelByValue?: Record<string, RendererPerformanceLevel>
}

export type RendererOptionMeta = {
  possibleValues?: string[] | Array<[string, string]>
  isCustomInput?: boolean
  min?: number
  max?: number
  unit?: string
  text?: string
  tooltip?: string
  /** What the option costs in performance, for UIs that show it next to the control. */
  performance?: RendererOptionPerformance
  requiresRestart?: boolean
  requiresChunksReload?: boolean
}

export type RendererShaderCubeDebugMode = 'off' | 'holes' | 'texIndex' | 'faces' | 'atlasAlpha'

const SHADER_CUBE_DEBUG_MODE_TO_VALUE: Record<RendererShaderCubeDebugMode, number> = {
  off: 0,
  holes: 1,
  texIndex: 2,
  faces: 3,
  atlasAlpha: 4
}

/** Maps stored option → `inWorldRenderingConfig.shaderCubeDebugMode` (0–4). */
export function rendererShaderCubeDebugModeToValue(mode: RendererShaderCubeDebugMode): number {
  return SHADER_CUBE_DEBUG_MODE_TO_VALUE[mode]
}

const MB = MENU_BACKGROUND_OPTION_DEFAULTS
/** shadows and color grading start off on low and mid-range mobile GPUs (Mali-G57 class), see gpuTier.ts */
const GPU_DEFAULTS = weakGpuDefaults(isWeakMobileGpu(detectGpuRenderer()))

/** Default values for options owned by minecraft-renderer (spread into app `defaultOptions`). */
export const RENDERER_DEFAULT_OPTIONS = {
  /** one mesher worker on weak mobile GPUs (see gpuTier) */
  rendererWorldPerformance: GPU_DEFAULTS.rendererWorldPerformance,
  rendererMeshersCountOverride: null as number | null,
  starfieldRendering: true as boolean,
  cloudsRendering: true as boolean,
  wavingGrass: true as boolean,
  /** WebGPU: waves, the sky in it, and darker with depth */
  waterEffects: GPU_DEFAULTS.waterEffects as boolean,
  /** WebGPU: torches and other items shine while somebody holds them */
  heldLight: true as boolean,
  /** Animated block textures (water, lava, fire, portals...): off keeps the first frame, basic switches frames, smooth also blends them like vanilla */
  animatedTextures: 'smooth' as 'off' | 'basic' | 'smooth',
  mipmapLevels: GPU_DEFAULTS.mipmapLevels as number,
  sunShadows: GPU_DEFAULTS.sunShadows,
  sunShadowsDistance: 64,
  antialiasing: 'off' as 'off' | 'fxaa',
  bloom: false as boolean,
  colorGrading: GPU_DEFAULTS.colorGrading,
  godRays: false as boolean,
  vignette: false as boolean,
  motionBlur: false as boolean,
  defaultSkybox: true as boolean,
  menuBackgroundMode: MB.mode,
  menuBackgroundMinecraftTextures: MB.minecraftTextures as boolean,
  menuBackgroundV2Scene: MB.v2Scene,
  menuBackgroundV2Camera: MB.v2Camera,
  menuBackgroundV2BlockGroup: MB.v2BlockGroup,
  menuBackgroundV2CameraSpeed: MB.v2CameraSpeedPercent,
  menuBackgroundV2BlockSpeed: MB.v2BlockSpeedPercent,
  rendererFuturisticReveal: false as boolean,
  /** vanilla Chunk Fade: new chunks dissolve in (ms, 0 = off) */
  chunkFadeMs: 750,
  /** WebGPU: simple land beyond the render distance */
  farLand: GPU_DEFAULTS.farLand as boolean,
  /** how far from the player it reaches, in chunks */
  farLandDistance: GPU_DEFAULTS.farLandDistance as number,
  rendererSmartCull: true as boolean,
  rendererPerfDebugOverlay: false as boolean,
  disableBlockEntityTextures: false as boolean,
  rendererShaderCubeDebugMode: 'off' as RendererShaderCubeDebugMode,
  showChunkBorders: false as boolean,
  renderEntities: true as boolean,
  renderDebug: 'basic' as 'none' | 'basic' | 'advanced',
  frameLimit: GPU_DEFAULTS.frameLimit,
  /** canvas pixel ratio: auto = at most 2x and lowered while the GPU can't keep up (phones report 3x) */
  renderResolution: 'auto' as 'auto' | 'native' | '2x' | '1.5x' | '1x',
  /** adaptive pacing: 60 FPS cap and a lower render distance while the game stutters (three/adaptivePacing.ts) */
  autoSmoothness: false as boolean,
  backgroundRendering: '20fps' as 'full' | '20fps' | '5fps',
  vanillaLook: false as boolean,
  smoothLighting: true as boolean,
  newVersionsLighting: true as boolean,
  clientLighting: true as boolean,
  entityLighting: true as boolean,
  vrSupport: true as boolean,
  vrPageGameRendering: false as boolean,
  clipWorldBelowY: undefined as number | undefined,
  highlightBlockColor: 'auto' as 'auto' | 'blue' | 'classic',
  loadPlayerSkins: true as boolean,
  renderEars: true as boolean,
  showHand: true as boolean,
  viewBobbing: true as boolean,
  dayCycleAndLighting: true as boolean,
  keepChunksDistance: 1,
  gpuPreference: 'default' as RendererGpuPreference,
  /** WebGL preserveDrawingBuffer: keeps the last frame readable so a screenshot (F2) can copy it; off saves GPU work (memory and a copy per frame on tiled GPUs) */
  preserveDrawingBuffer: true as boolean,
  fov: 75
} as const

export type RendererDefaultOptionKey = keyof typeof RENDERER_DEFAULT_OPTIONS

/** App options storage shape for renderer-owned keys. */
export type RendererStorageOptions = typeof RENDERER_DEFAULT_OPTIONS

/** Visual effect options in the order a live tuning UI lists them. */
export const RENDERER_EFFECT_OPTION_KEYS = [
  'wavingGrass',
  'waterEffects',
  'heldLight',
  'colorGrading',
  'vanillaLook',
  'sunShadows',
  'sunShadowsDistance',
  'antialiasing',
  'bloom',
  'godRays',
  'vignette',
  'motionBlur'
] as const satisfies readonly RendererDefaultOptionKey[]

export type RendererEffectOptionKey = (typeof RENDERER_EFFECT_OPTION_KEYS)[number]
export type RendererEffectOptions = Pick<RendererStorageOptions, RendererEffectOptionKey>
export type RendererVisualProfileId = 'vanilla' | 'default' | 'maximum'

/**
 * One-click presets of the visual effects. `default` is what a fresh install gets (cheap enough for phones).
 * `maximum` is for desktop GPUs: everything but motion blur and the vignette, which are a matter of taste and stay manual toggles.
 */
export const RENDERER_VISUAL_PROFILES: Record<RendererVisualProfileId, { label: string; description: string; options: RendererEffectOptions }> = {
  vanilla: {
    label: 'Vanilla',
    description: 'All visual effects off, vanilla face shading',
    options: {
      wavingGrass: false,
      waterEffects: false,
      heldLight: false,
      colorGrading: 'off',
      vanillaLook: true,
      sunShadows: 'off',
      sunShadowsDistance: 64,
      antialiasing: 'off',
      bloom: false,
      godRays: false,
      vignette: false,
      motionBlur: false
    }
  },
  default: {
    label: 'Default',
    description:
      GPU_DEFAULTS.sunShadows === 'off'
        ? 'Cheap effects for this GPU: waving grass (shadows and colour grading cost too much here)'
        : 'Cheap effects: waving grass, warm colours, sun shadows',
    options: {
      wavingGrass: RENDERER_DEFAULT_OPTIONS.wavingGrass,
      waterEffects: RENDERER_DEFAULT_OPTIONS.waterEffects,
      heldLight: RENDERER_DEFAULT_OPTIONS.heldLight,
      colorGrading: RENDERER_DEFAULT_OPTIONS.colorGrading,
      vanillaLook: RENDERER_DEFAULT_OPTIONS.vanillaLook,
      sunShadows: RENDERER_DEFAULT_OPTIONS.sunShadows,
      sunShadowsDistance: RENDERER_DEFAULT_OPTIONS.sunShadowsDistance,
      antialiasing: RENDERER_DEFAULT_OPTIONS.antialiasing,
      bloom: RENDERER_DEFAULT_OPTIONS.bloom,
      godRays: RENDERER_DEFAULT_OPTIONS.godRays,
      vignette: RENDERER_DEFAULT_OPTIONS.vignette,
      motionBlur: RENDERER_DEFAULT_OPTIONS.motionBlur
    }
  },
  maximum: {
    label: 'Maximum',
    description: 'Everything on for desktop GPUs (soft shadows, FXAA, bloom, god rays), no motion blur or vignette',
    options: {
      wavingGrass: true,
      waterEffects: true,
      heldLight: true,
      colorGrading: 'warm',
      vanillaLook: false,
      sunShadows: 'soft',
      sunShadowsDistance: 64,
      antialiasing: 'fxaa',
      bloom: true,
      godRays: true,
      vignette: false,
      motionBlur: false
    }
  }
}

/** Cost level of an option for its current value (what turning it on costs while it is off), undefined without a note. */
export function rendererOptionPerformanceLevel(key: RendererDefaultOptionKey, value: unknown): RendererPerformanceLevel | undefined {
  const performance = RENDERER_OPTIONS_META[key]?.performance
  if (!performance) return undefined
  return performance.levelByValue?.[String(value)] ?? performance.level
}

/** Footer for UIs that show the `performance` notes: where the numbers come from. */
export const RENDERER_PERFORMANCE_NOTE = 'Costs measured on an Apple M5. Older GPUs and phones pay more, mostly for shadows and anything full-screen.'

/** The profile the given options match exactly, undefined when they are custom. */
export function detectVisualProfile(options: Partial<RendererEffectOptions>): RendererVisualProfileId | undefined {
  for (const [id, profile] of Object.entries(RENDERER_VISUAL_PROFILES) as Array<
    [RendererVisualProfileId, (typeof RENDERER_VISUAL_PROFILES)[RendererVisualProfileId]]
  >) {
    if (RENDERER_EFFECT_OPTION_KEYS.every(key => options[key] === profile.options[key])) return id
  }
  return undefined
}

/**
 * Migrate persisted / legacy option keys into current {@link RENDERER_DEFAULT_OPTIONS} shape.
 * Call when loading saved settings (safe to run on every load).
 */
export function migrateRendererOptions(saved: Record<string, unknown>): void {
  if (saved.highPerformanceGpu) {
    saved.gpuPreference = 'high-performance'
    delete saved.highPerformanceGpu
  }
  // there is only one mesher now
  delete saved.rendererMesher
  delete saved.wasmExperimentalMesher
  delete saved.rendererWasmMesher
  delete saved.rendererShaderCubeBlocks

  if (saved.menuBackgroundMode === 'futuristic') {
    saved.menuBackgroundMode = 'v2'
  }
  const futuristicToV2: Array<[string, string]> = [
    ['menuBackgroundFuturisticScene', 'menuBackgroundV2Scene'],
    ['menuBackgroundFuturisticCamera', 'menuBackgroundV2Camera'],
    ['menuBackgroundFuturisticBlockGroup', 'menuBackgroundV2BlockGroup'],
    ['menuBackgroundFuturisticCameraSpeed', 'menuBackgroundV2CameraSpeed'],
    ['menuBackgroundFuturisticBlockSpeed', 'menuBackgroundV2BlockSpeed']
  ]
  for (const [oldKey, newKey] of futuristicToV2) {
    if (saved[oldKey] !== undefined && saved[newKey] === undefined) {
      saved[newKey] = saved[oldKey]
    }
    delete saved[oldKey]
  }

  // 0 was "off" before there was a switch for it
  if (saved.farLandDistance === 0) {
    saved.farLand ??= false
    delete saved.farLandDistance
  }

  // Internal one-shot flag from an earlier lighting-default migration. Never a user option.
  delete saved.migratedNewVersionsLightingDefault
}

/**
 * Runtime `enableLighting` from the stored option and protocol.
 * Pre-1.13 (no blockStateId) always lights. Missing protocol (menu, no bot) must not throw.
 */
export function resolveEnableLighting(newVersionsLighting: boolean, blockStateIdSupported: boolean | undefined): boolean {
  return blockStateIdSupported !== true || newVersionsLighting
}

/** Settings UI metadata for {@link RENDERER_DEFAULT_OPTIONS} keys. */
export const RENDERER_OPTIONS_META: Partial<Record<RendererDefaultOptionKey, RendererOptionMeta>> = {
  menuBackgroundMode: {
    possibleValues: [
      ['classic', 'Classic'],
      ['v2', 'V2'],
      ['tunnel', 'Tunnel'],
      ['tunnelCalm', 'Tunnel (calm)']
    ],
    tooltip: 'Tunnel: an endless flight through a block tunnel, only with a WebGPU renderer (with WebGL V2 is shown). Calm is slower and darker.',
    requiresRestart: true
  },
  menuBackgroundMinecraftTextures: {
    text: 'Minecraft block textures',
    tooltip: 'Use block atlas on V2 menu cubes (loads assets on menu)'
  },
  menuBackgroundV2Scene: {
    possibleValues: V2_SCENE_IDS.map(id => [id, V2_SCENE_LABELS[id]] as [string, string])
  },
  menuBackgroundV2Camera: {
    possibleValues: V2_CAMERA_IDS.map(id => [id, V2_CAMERA_LABELS[id]] as [string, string])
  },
  menuBackgroundV2BlockGroup: {
    possibleValues: MINECRAFT_BLOCK_GROUP_IDS.map(id => [id, MINECRAFT_BLOCK_GROUP_LABELS[id]] as [string, string]),
    text: 'Block pool',
    tooltip: 'Block set for textured menu cubes (requires Minecraft textures)'
  },
  menuBackgroundV2CameraSpeed: {
    text: 'Camera speed',
    tooltip: 'Orbit / fly-through camera path speed. 0 freezes the path; mouse parallax still works.',
    min: 0,
    max: 200,
    unit: '%'
  },
  menuBackgroundV2BlockSpeed: {
    text: 'Block speed',
    tooltip: 'Floating blocks and sky rotation. Independent of camera path speed.',
    min: 0,
    max: 200,
    unit: '%'
  },
  rendererWorldPerformance: {
    text: 'World performance',
    tooltip:
      'World meshers: background workers that build chunk geometry (Low Energy 1, Normal 2, Maximum up to 8). More meshers load chunks faster, but cause more FPS drops when big chunks arrive.',
    possibleValues: [
      ['low-energy', 'Low Energy'],
      ['normal', 'Normal'],
      ['maximum', 'Maximum']
    ]
  },
  starfieldRendering: {
    text: 'Starfield'
  },
  cloudsRendering: {
    text: 'Clouds',
    performance: { level: 'free', note: 'About +0.1 ms GPU at 1080p with the sky in view.' }
  },
  wavingGrass: {
    text: 'Waving grass',
    tooltip: 'Grass, flowers, crops and leaves sway in the wind.',
    performance: { level: 'free', note: 'Plants move in the vertex shader.' }
  },
  waterEffects: {
    text: 'Realistic water',
    tooltip:
      'Waves with the sky and a golden sun in them instead of the texture of the game. Clear and turquoise where it is shallow, dark blue where it is deep. WebGPU only.',
    performance: { level: 'moderate', note: 'With the screen full of water about +0.4 ms GPU at 1080p, +1.5 ms at 4K. Nothing without water.' }
  },
  heldLight: {
    text: 'Light in the hand',
    tooltip: 'Torches, lanterns and other things that shine also do it while you or somebody near you holds them. WebGPU only.',
    performance: { level: 'free', note: 'Worked out at the corners of the blocks.' }
  },
  sunShadows: {
    text: 'Sun shadows',
    tooltip: 'Shadows cast by blocks in daylight. Soft uses a wider, smoother filter (more GPU work).',
    performance: {
      level: 'light',
      levelByValue: { soft: 'moderate' },
      note: 'Normal +0.3 ms GPU, soft +3 ms (16 lookups per pixel instead of 4). The shadow map is redrawn about 5 times a second.'
    },
    possibleValues: [
      ['off', 'Off'],
      ['normal', 'Normal'],
      ['soft', 'Soft']
    ]
  },
  animatedTextures: {
    text: 'Animated blocks',
    tooltip:
      'Animated block textures such as water, lava, fire and portals. Basic switches frames, smooth also blends them like vanilla. Off keeps the first frame of each.',
    possibleValues: [
      ['off', 'Off'],
      ['basic', 'Basic'],
      ['smooth', 'Smooth']
    ]
  },
  mipmapLevels: {
    text: 'Mipmap levels',
    tooltip: 'Far blocks use smaller versions of their textures, so they do not flicker while you move. 0 is off. WebGPU only.',
    performance: { level: 'light', note: '+0.2 ms GPU at 1080p, 1.3 MB of graphics memory.' },
    min: 0,
    max: 4,
    unit: ''
  },
  antialiasing: {
    text: 'Antialiasing',
    tooltip: 'Smooths jagged block edges (FXAA). Slightly softens textures.',
    performance: {
      level: 'light',
      note: 'One full-screen pass: +0.3 ms at 1080p, about +3 ms at 4K. Slightly softens textures.'
    },
    possibleValues: [
      ['off', 'Off'],
      ['fxaa', 'FXAA']
    ]
  },
  bloom: {
    text: 'Bloom',
    tooltip: 'Glow around light emitting blocks (torches, lava, glowstone...). Several extra passes.',
    performance: { level: 'moderate', note: 'About 8 extra passes: +0.5 ms at 1080p, about +4 ms at 4K.' }
  },
  colorGrading: {
    text: 'Color grading',
    tooltip: 'Film-like tone curve and colour look for world blocks (done in the block shaders, no extra cost).',
    performance: { level: 'free', note: 'A few shader operations per block pixel.' },
    possibleValues: [
      ['off', 'Off'],
      ['warm', 'Warm'],
      ['cinematic', 'Cinematic'],
      ['vivid', 'Vivid']
    ]
  },
  godRays: {
    text: 'God rays',
    tooltip: 'Light shafts from the sun through gaps in terrain and clouds.',
    performance: { level: 'light', note: 'Free while the sun is off screen, up to +2 ms with the sun in view.' }
  },
  vignette: {
    text: 'Vignette',
    tooltip: 'Darkens the screen edges in dark places like vanilla does: none in daylight, full strength in caves and at night.',
    performance: { level: 'free', note: 'Darkens the screen edges.' }
  },
  motionBlur: {
    text: 'Motion blur',
    tooltip: 'Blur when the camera moves or turns.',
    performance: { level: 'light', note: '+0.2 ms while turning at 1080p, about +3 ms at 4K. Free while standing still.' }
  },
  sunShadowsDistance: {
    text: 'Shadow distance',
    tooltip: 'Blocks around you that receive sun shadows. Larger distances make shadows blurrier.',
    performance: { level: 'light', note: 'Farther is blurrier, and soft shadows get much slower with it (128 blocks: +12 ms).' },
    min: 16,
    max: 128,
    unit: ' blocks'
  },
  defaultSkybox: {
    text: 'Default skybox'
  },
  rendererFuturisticReveal: {
    text: 'Futuristic world reveal',
    tooltip: 'New chunks appear as glowing block edges first, then fill in.',
    performance: { level: 'free', note: 'Done in the block shaders, like the chunk fade.' }
  },
  chunkFadeMs: {
    text: 'Chunk fade',
    tooltip: 'New chunks fade in, like vanilla. 0 shows them at once. Chunks near you never fade.',
    performance: { level: 'free', note: 'One texture read per vertex while on.' },
    min: 0,
    max: 2000,
    unit: ' ms'
  },
  farLand: {
    text: 'Far land',
    tooltip:
      'Shows simple land instead of fog beyond the render distance. In singleplayer all of it is there at once, on servers as far as they send chunks, and where you have been. WebGPU only, not in the Nether.',
    performance: { level: 'light', note: '+0.2 to 0.7 ms GPU, about +2 ms on a low-end phone.' }
  },
  farLandDistance: {
    text: 'Far land distance',
    tooltip: 'How far the land reaches, in chunks from you. It only starts beyond the render distance, so a smaller value shows none.',
    min: 4,
    max: 62,
    unit: ' chunks'
  },
  rendererSmartCull: {
    text: 'Smart Cull',
    tooltip: 'Skip drawing blocks and entities in sections the camera cannot see into. Big GPU saving underground and in dense worlds.'
  },
  rendererPerfDebugOverlay: {
    text: 'Performance debug overlay'
  },
  disableBlockEntityTextures: {
    text: 'Disable block entity textures',
    tooltip: 'Skips signs, banners, heads, maps, etc.'
  },
  rendererShaderCubeDebugMode: {
    text: 'Shader cube debug',
    tooltip: 'Instanced cube path visualization (requires shader cubes enabled).',
    possibleValues: [
      ['off', 'Off'],
      ['holes', 'Hole test (red)'],
      ['texIndex', 'Tile index colors'],
      ['faces', 'Face id colors'],
      ['atlasAlpha', 'Atlas alpha']
    ]
  },
  showChunkBorders: {
    text: 'Chunk borders'
  },
  renderEntities: {
    text: 'Render entities'
  },
  renderDebug: {
    possibleValues: ['advanced', 'basic', 'none']
  },
  frameLimit: {
    text: 'Frame limit',
    tooltip: 'false = VSync / unlimited when focused'
  },
  autoSmoothness: {
    text: 'Auto smoothness (experimental)',
    tooltip:
      'Experimental. While the game stutters, caps the frame rate at 60 and lowers the render distance a step (only what is drawn, not the server setting), then raises it back once play stays smooth.'
  },
  renderResolution: {
    text: 'Render resolution',
    tooltip:
      'Pixels drawn per screen point. Auto draws at most 2x and lowers the resolution while the GPU cannot keep 50 FPS, then raises it back. Native uses the full screen density (3x on many phones: about twice the GPU work of 2x).',
    possibleValues: [
      ['auto', 'Auto'],
      ['native', 'Native'],
      ['2x', '2x'],
      ['1.5x', '1.5x'],
      ['1x', '1x']
    ],
    performance: { level: 'light', note: 'GPU work grows with the pixel count.', levelByValue: { native: 'heavy', '1x': 'free' } }
  },
  backgroundRendering: {
    text: 'Background FPS limit',
    possibleValues: [
      ['full', 'NO'],
      ['5fps', '5 FPS'],
      ['20fps', '20 FPS']
    ]
  },
  vanillaLook: {
    text: 'Vanilla shading',
    tooltip: 'On: Minecraft-style face shading. Off: higher-contrast client shading.',
    performance: { level: 'free', note: 'Only changes how block faces are shaded.' }
  },
  smoothLighting: {},
  newVersionsLighting: {
    text: 'Lighting in newer versions',
    tooltip: 'Block and sky lighting for 1.13+. Off renders the world fullbright.'
  },
  clientLighting: {
    text: 'Client lighting (1.17+)',
    tooltip:
      'Computes block and sky light in the browser, so placed and broken blocks light up at once and sun shadows read correctly. Off uses the light the server sends.'
  },
  entityLighting: {
    text: 'Entity lighting',
    tooltip: 'Light entities from block and sky light. Requires world lighting to be enabled; off keeps entities fullbright.'
  },
  vrSupport: {
    text: 'VR support',
    tooltip: 'Shows VR entry; does not force VR on. Works best with a WebGL renderer (Auto picks one in headset browsers).'
  },
  vrPageGameRendering: {
    text: 'VR page game rendering'
  },
  clipWorldBelowY: {
    text: 'Clip world below Y'
  },
  highlightBlockColor: {
    possibleValues: [
      ['auto', 'Auto'],
      ['blue', 'Blue'],
      ['classic', 'Classic']
    ]
  },
  loadPlayerSkins: {},
  renderEars: {
    tooltip: 'Deadmau5 ears when the skin texture includes them'
  },
  showHand: {},
  viewBobbing: {},
  dayCycleAndLighting: {
    text: 'Day cycle'
  },
  keepChunksDistance: {
    text: 'Keep chunks distance',
    tooltip: 'Extra distance before unloading chunks',
    max: 5,
    unit: ''
  },
  fov: {
    min: 30,
    max: 110,
    unit: '°',
    text: 'FOV'
  },
  preserveDrawingBuffer: {
    text: 'Screenshot Buffer (F2)',
    tooltip:
      'Keeps the last frame so F2 can save a screenshot. Turning it off saves some GPU work, mostly on older GPUs and phones, but F2 then does nothing. Applies after a reload.',
    requiresRestart: true
  },
  gpuPreference: {
    text: 'GPU preference',
    tooltip: 'WebGL power preference. Requires reload / backend restart to apply.',
    requiresRestart: true,
    possibleValues: [
      ['default', 'Auto'],
      ['high-performance', 'Dedicated'],
      ['low-power', 'Low power']
    ]
  }
}

/** Grouped keys for the Render settings screen (section title + option keys). */
export const RENDERER_RENDER_GUI_SECTIONS: ReadonlyArray<{
  title: string
  keys: readonly RendererDefaultOptionKey[]
}> = [
  {
    title: 'World rendering',
    keys: [
      'rendererWorldPerformance',
      'starfieldRendering',
      'cloudsRendering',
      'wavingGrass',
      'waterEffects',
      'heldLight',
      'chunkFadeMs',
      'farLand',
      'farLandDistance',
      'animatedTextures',
      'mipmapLevels',
      'sunShadows',
      'sunShadowsDistance',
      'antialiasing',
      'bloom',
      'colorGrading',
      'godRays',
      'vignette',
      'motionBlur',
      'defaultSkybox',
      'disableBlockEntityTextures',
      'showChunkBorders',
      'renderEntities',
      'smoothLighting',
      'vanillaLook',
      'newVersionsLighting',
      'clientLighting',
      'entityLighting',
      'dayCycleAndLighting',
      'loadPlayerSkins',
      'renderEars',
      'showHand',
      'viewBobbing',
      'fov',
      'keepChunksDistance',
      'highlightBlockColor',
      'clipWorldBelowY',
      'rendererSmartCull'
    ]
  },
  {
    title: 'Frame pacing',
    keys: ['renderResolution', 'autoSmoothness', 'frameLimit', 'backgroundRendering', 'renderDebug', 'gpuPreference']
  },
  {
    title: 'VR',
    keys: ['vrSupport', 'vrPageGameRendering']
  },
  {
    title: 'Menu background',
    keys: [
      'menuBackgroundMode',
      'menuBackgroundMinecraftTextures',
      'menuBackgroundV2Scene',
      'menuBackgroundV2Camera',
      'menuBackgroundV2BlockGroup',
      'menuBackgroundV2CameraSpeed',
      'menuBackgroundV2BlockSpeed'
    ]
  },
  {
    title: 'Renderer debug',
    keys: ['rendererFuturisticReveal', 'rendererPerfDebugOverlay', 'rendererShaderCubeDebugMode']
  }
]
