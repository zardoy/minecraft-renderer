import * as THREE from 'three'
import { SWAY_PERIOD, SWAY_TIME_PERIOD } from './shaders/foliageSwayGlsl'
import { COLOR_GRADING_PRESETS, type ColorGradingPreset } from './colorGrading'
import { SectionFade } from './sectionFade'

/** how new sections appear: dissolving in (like vanilla's chunk fade), as lines that turn into blocks, or at once */
export type SectionFadeMode = 'off' | 'fade' | 'matrix'

/**
 * Which block shader family a material belongs to (decides the defines it gets). `legacyBlended` materials draw with
 * alpha blending, so their alpha output must stay the real texture alpha (no emission encoding). `cubeFade` / `legacyFade` draw the
 * sections that are still fading in, blended over the terrain (see ChunkMeshManager's fade pass): their alpha is the fade.
 * `cubeLines` / `legacyLines`: the lines of the matrix reveal over them.
 */
export type BlockMaterialKind = 'cube' | 'legacy' | 'legacyBlended' | 'cubeFade' | 'legacyFade' | 'cubeLines' | 'legacyLines'

export type SunShadowsMode = 'off' | 'normal' | 'soft'

type AtlasJson = {
  width: number
  height: number
  suSv?: number
  textures: Record<string, { u: number; v: number; su?: number; sv?: number }>
}

/** Grid of the tile flags texture, in atlas pixels. Shader cubes use 16px tiles, so a cell is one cube tile index. */
export const TILE_FLAG_CELL = 16
/** Tile flag channels (RGBA8, 255 = set). */
export const TILE_FLAG = { leaves: 0, emissive: 1 } as const

/** Light sources: their bright texels glow with bloom. Latest and pre-flattening texture names. */
const EMISSIVE_TEXTURE =
  /^(glowstone|sea_lantern|shroomlight|lava_(still|flow)|magma(_block)?|(soul_)?fire_[01]|fire_layer_[01]|(soul_|redstone_)?torch(_on)?|(soul_)?lantern|jack_o_lantern|pumpkin_face_on|redstone_lamp_on|beacon|end_rod|glow_lichen|\w+_froglight(_side|_top)?|(soul_)?campfire_fire|crying_obsidian|respawn_anchor_top|(blast_)?furnace_front_on|smoker_front_on|(nether_)?portal|amethyst_cluster|sea_pickle|ochre_froglight\w*)$/

export function tileFlagsForTexture(name: string): number[] {
  const flags: number[] = []
  if (name.includes('leaves')) flags.push(TILE_FLAG.leaves)
  if (EMISSIVE_TEXTURE.test(name)) flags.push(TILE_FLAG.emissive)
  return flags
}

/**
 * One RGBA texel per 16px atlas cell with the TILE_FLAG channels of the texture covering it. Laid out
 * `atlasWidth / 16` wide: shader cubes texelFetch it by their 12-bit tile index (same row-major layout as
 * TextureIndexMapping), legacy geometry by `floor(uv * atlasSize / 16)`.
 */
export function buildTileFlags(atlas: AtlasJson): { data: Uint8Array; width: number; height: number } | undefined {
  if (atlas.width % TILE_FLAG_CELL || atlas.height % TILE_FLAG_CELL) return undefined
  const width = atlas.width / TILE_FLAG_CELL
  const height = atlas.height / TILE_FLAG_CELL
  const data = new Uint8Array(width * height * 4)
  for (const [name, info] of Object.entries(atlas.textures)) {
    const flags = tileFlagsForTexture(name)
    if (!flags.length) continue
    const col0 = Math.floor((info.u * atlas.width) / TILE_FLAG_CELL + 1e-6)
    const row0 = Math.floor((info.v * atlas.height) / TILE_FLAG_CELL + 1e-6)
    const cols = Math.max(1, Math.round(((info.su ?? atlas.suSv ?? 0) * atlas.width) / TILE_FLAG_CELL))
    const rows = Math.max(1, Math.round(((info.sv ?? atlas.suSv ?? 0) * atlas.height) / TILE_FLAG_CELL))
    for (let row = row0; row < Math.min(row0 + rows, height); row++) {
      for (let col = col0; col < Math.min(col0 + cols, width); col++) {
        if (col < 0 || row < 0) continue
        for (const flag of flags) data[(row * width + col) * 4 + flag] = 255
      }
    }
  }
  return { data, width, height }
}

/** Seconds for the sway shader, wrapped to keep float precision (the wind is periodic over SWAY_TIME_PERIOD). */
export function wrapSwayTime(nowMs: number): number {
  return (nowMs / 1000) % SWAY_TIME_PERIOD
}

/** Render origin modulo the sway period, always non-negative. */
export function swayOriginMod(value: number): number {
  return ((value % SWAY_PERIOD) + SWAY_PERIOD) % SWAY_PERIOD
}

/**
 * Optional visual effects of the chunk block shaders. Owns the uniforms shared by every block material (one object,
 * referenced from each material, so a single write updates all of them) and the defines that switch effects on.
 * Off effects add no define, so their shader code is not compiled and costs nothing.
 */
export class BlockEffects {
  readonly uniforms = {
    u_swayTime: { value: 0 },
    u_swayOriginMod: { value: new THREE.Vector3() },
    u_tileFlags: { value: null as THREE.Texture | null },
    // Sun shadows, written by the sunShadows module (see shaders/sunShadowGlsl.ts)
    u_shadowMap: { value: null as THREE.DepthTexture | null },
    u_shadowMatrix: { value: new THREE.Matrix4() },
    u_shadowParams: { value: new THREE.Vector4() },
    u_shadowBias: { value: new THREE.Vector2() },
    u_shadowNormalOffset: { value: 0 },
    u_sunDir: { value: new THREE.Vector3(0, 1, 0) },
    // Colour grading, see colorGrading.ts
    u_gradeExposure: { value: 1 },
    u_gradeContrast: { value: 1 },
    u_gradeSaturation: { value: 1 },
    u_gradeFilmic: { value: 0 },
    u_gradeTint: { value: new THREE.Vector3(1, 1, 1) },
    u_gradeShadowTint: { value: new THREE.Vector3() },
    u_gradeHighlightTint: { value: new THREE.Vector3(1, 1, 1) },
    // New sections fading in, see shaders/sectionFadeGlsl.ts
    u_sectionFadeTex: { value: null as THREE.Texture | null },
    u_sectionFadeTime: { value: new THREE.Vector2(0, 0.75) },
    u_sectionFadeMinY: { value: 0 },
    u_sectionFadeOriginSection: { value: new THREE.Vector3() },
    u_sectionFadeOriginRem: { value: new THREE.Vector3() }
  }

  /** start times of the sections fading in (created when the fade is first turned on) */
  sectionFade: SectionFade | null = null
  private sectionFadeMode: SectionFadeMode = 'off'

  private readonly materials = new Map<THREE.ShaderMaterial, BlockMaterialKind>()
  private wavingFoliage = false
  private sunShadows: SunShadowsMode = 'off'
  private blockEmission = false
  private colorGrading: ColorGradingPreset = 'off'
  private tileFlagsTexture: THREE.DataTexture | null = null

  /** Call for every block material once it is created. */
  register(material: THREE.ShaderMaterial, kind: BlockMaterialKind): void {
    Object.assign(material.uniforms, this.uniforms)
    this.materials.set(material, kind)
    this.applyDefines(material, kind)
  }

  unregister(material: THREE.ShaderMaterial): void {
    this.materials.delete(material)
  }

  isWavingFoliageEnabled(): boolean {
    return this.wavingFoliage
  }

  setWavingFoliage(enabled: boolean): void {
    if (this.wavingFoliage === enabled) return
    this.wavingFoliage = enabled
    this.refreshDefines()
  }

  getSunShadows(): SunShadowsMode {
    return this.sunShadows
  }

  setSunShadows(mode: SunShadowsMode): void {
    if (this.sunShadows === mode) return
    this.sunShadows = mode
    this.refreshDefines()
  }

  getColorGrading(): ColorGradingPreset {
    return this.colorGrading
  }

  /** Switching between looks only writes uniforms; the shader is recompiled just when grading turns on or off. */
  setColorGrading(preset: ColorGradingPreset): void {
    if (this.colorGrading === preset) return
    const wasOn = this.colorGrading !== 'off'
    this.colorGrading = preset
    if (preset !== 'off') {
      const p = COLOR_GRADING_PRESETS[preset]
      const u = this.uniforms
      u.u_gradeExposure.value = p.exposure
      u.u_gradeContrast.value = p.contrast
      u.u_gradeSaturation.value = p.saturation
      u.u_gradeFilmic.value = p.filmic
      u.u_gradeTint.value.set(...p.tint)
      u.u_gradeShadowTint.value.set(...p.shadowTint)
      u.u_gradeHighlightTint.value.set(...p.highlightTint)
    }
    if (wasOn !== (preset !== 'off')) this.refreshDefines()
  }

  isBlockEmissionEnabled(): boolean {
    return this.blockEmission
  }

  /**
   * Opaque block shaders write light emission into the frame alpha (see shaders/blockEmissionGlsl.ts), read by the
   * bloom and heat haze post effects.
   */
  setBlockEmission(enabled: boolean): void {
    if (this.blockEmission === enabled) return
    this.blockEmission = enabled
    this.refreshDefines()
  }

  setTileFlagsFromAtlas(atlas: AtlasJson | undefined): void {
    this.tileFlagsTexture?.dispose()
    this.tileFlagsTexture = null
    const flags = atlas && buildTileFlags(atlas)
    if (flags) {
      const texture = new THREE.DataTexture(flags.data, flags.width, flags.height, THREE.RGBAFormat, THREE.UnsignedByteType)
      texture.magFilter = THREE.NearestFilter
      texture.minFilter = THREE.NearestFilter
      texture.generateMipmaps = false
      texture.needsUpdate = true
      this.tileFlagsTexture = texture
    }
    this.uniforms.u_tileFlags.value = this.tileFlagsTexture
  }

  setSwayTime(nowMs: number): void {
    this.uniforms.u_swayTime.value = wrapSwayTime(nowMs)
  }

  /** Must run before the frame is drawn whenever the render origin may have moved (rebase). */
  setRenderOrigin(renderOrigin: { x: number; y: number; z: number }): void {
    this.uniforms.u_swayOriginMod.value.set(swayOriginMod(renderOrigin.x), swayOriginMod(renderOrigin.y), swayOriginMod(renderOrigin.z))
    const section = (v: number) => Math.floor(v / 16)
    this.uniforms.u_sectionFadeOriginSection.value.set(section(renderOrigin.x), section(renderOrigin.y), section(renderOrigin.z))
    this.uniforms.u_sectionFadeOriginRem.value.set(
      renderOrigin.x - section(renderOrigin.x) * 16,
      renderOrigin.y - section(renderOrigin.y) * 16,
      renderOrigin.z - section(renderOrigin.z) * 16
    )
  }

  getSectionFadeMode(): SectionFadeMode {
    return this.sectionFadeMode
  }

  /** How new sections appear and for how long (seconds; 0 turns the fade off). Recompiles only when the mode changes. */
  setSectionFade(mode: SectionFadeMode, durationSec: number): void {
    const effective: SectionFadeMode = durationSec > 0 ? mode : 'off'
    this.uniforms.u_sectionFadeTime.value.y = durationSec
    if (effective !== 'off' && !this.sectionFade) {
      this.sectionFade = new SectionFade()
      this.uniforms.u_sectionFadeTex.value = this.sectionFade.texture
    }
    if (this.sectionFade) {
      this.sectionFade.durationSec = durationSec
      this.sectionFade.lateSectionsFadeAlone = mode === 'fade'
    }
    if (this.sectionFadeMode === effective) return
    this.sectionFadeMode = effective
    this.refreshDefines()
  }

  setSectionFadeWorldMinY(minY: number): void {
    this.sectionFade?.setMinSectionY(minY)
    this.uniforms.u_sectionFadeMinY.value = Math.floor(minY / 16)
  }

  /**
   * Seconds until the section is there completely (0 = drawn normally): mirrors the shader's `sectionFadeVisibility` (start time and
   * the camera's own column), so the fade pass gets exactly the sections the shader would fade.
   */
  sectionFadeRemaining(sectionKey: string, cameraWorldX: number, cameraWorldZ: number, nowMs = performance.now()): number {
    if (this.sectionFadeMode === 'off' || !this.sectionFade) return 0
    const start = this.sectionFade.startOf(sectionKey)
    if (start <= 0) return 0
    const remaining = start + this.uniforms.u_sectionFadeTime.value.y - this.sectionFade.now(nowMs)
    if (remaining <= 0) return 0
    const comma = sectionKey.indexOf(',')
    const x = Number(sectionKey.slice(0, comma))
    const z = Number(sectionKey.slice(sectionKey.lastIndexOf(',') + 1))
    // like the shader: the camera's own column (within 8 blocks of its centre) never fades
    if (Math.hypot(x + 8 - cameraWorldX, z + 8 - cameraWorldZ) <= 8) return 0
    return remaining
  }

  /** A section became visible (first mesh shown, or its chunk revealed): it fades in once per load. */
  sectionShown(sectionKey: string): void {
    if (this.sectionFadeMode !== 'off') this.sectionFade?.sectionShown(sectionKey)
  }

  /** A section became visible because of a block change: shown fully at once, never faded. */
  sectionShownWithoutFade(sectionKey: string): void {
    this.sectionFade?.sectionShownWithoutFade(sectionKey)
  }

  sectionForgotten(sectionKey: string): void {
    this.sectionFade?.sectionForgotten(sectionKey)
  }

  /** Per frame while the fade is on: the clock of the fade. */
  updateSectionFade(nowMs: number, around?: SectionFade['firstWave']): void {
    if (this.sectionFadeMode === 'off' || !this.sectionFade) return
    this.sectionFade.firstWave = this.sectionFadeMode === 'matrix' ? around : undefined
    this.uniforms.u_sectionFadeTime.value.x = this.sectionFade.now(nowMs)
  }

  dispose(): void {
    this.tileFlagsTexture?.dispose()
    this.tileFlagsTexture = null
    this.sectionFade?.dispose()
    this.sectionFade = null
    this.materials.clear()
  }

  private refreshDefines(): void {
    for (const [material, kind] of this.materials) {
      this.applyDefines(material, kind)
      material.needsUpdate = true
    }
  }

  private applyDefines(material: THREE.ShaderMaterial, kind: BlockMaterialKind): void {
    const defines = { ...material.defines }
    const set = (name: string, on: boolean) => {
      if (on) defines[name] = ''
      else delete defines[name]
    }
    set('WAVING_FOLIAGE', this.wavingFoliage)
    set('WAVING_FOLIAGE_LEGACY', this.wavingFoliage && kind !== 'cube')
    set('WAVING_FOLIAGE_CUBE', this.wavingFoliage && kind === 'cube')
    set('BLOCK_GRADING', this.colorGrading !== 'off')
    set('SUN_SHADOWS', this.sunShadows !== 'off')
    set('SUN_SHADOWS_SOFT', this.sunShadows === 'soft')
    const lines = kind === 'cubeLines' || kind === 'legacyLines'
    const fadePass = kind === 'cubeFade' || kind === 'legacyFade' || lines
    set('BLOCK_EMISSION', this.blockEmission && kind !== 'legacyBlended' && !fadePass)
    set('SECTION_FADE', this.sectionFadeMode !== 'off')
    // not on the terrain: a shader that can discard is slower on phones, and nothing there is fading
    set('SECTION_FADE_MATRIX', this.sectionFadeMode === 'matrix' && (fadePass || kind === 'legacyBlended'))
    set('SECTION_FADE_LINES', lines)
    set('SECTION_FADE_SET_ALPHA', this.sectionFadeMode !== 'off' && fadePass && !lines)
    set('SECTION_FADE_MUL_ALPHA', this.sectionFadeMode !== 'off' && kind === 'legacyBlended')
    material.defines = defines
  }
}
