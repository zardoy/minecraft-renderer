/**
 * Optional looks of the WebGPU block shaders, the counterpart of `three/blockEffects.ts`: waving plants, sun shadows, colour
 * grading and the light emission bloom reads. The uniforms are shared by all block materials. What is off is not in the shader:
 * switching something on or off changes `version`, and the world passes then build their materials again.
 */

import * as THREE from 'three/webgpu'
import { uniform } from 'three/tsl'

import type { WorldRendererConfig } from '../graphicsBackend'
import { buildTileFlags, swayOriginMod, wrapSwayTime, type SunShadowsMode } from '../three/blockEffects'
import { COLOR_GRADING_PRESETS } from '../three/colorGrading'
import { type HeldLight, MAX_HELD_LIGHTS } from '../lighting/heldLights'
import { AtlasMipmaps, MAX_MIPMAP_LEVELS } from './atlasMipmaps'

export type BlockEffectSwitches = {
  readonly wavingFoliage: boolean
  readonly colorGrading: boolean
  readonly blockEmission: boolean
  readonly sunShadows: SunShadowsMode
  readonly futuristicReveal: boolean
  readonly mipmaps: boolean
  readonly water: boolean
  readonly heldLight: boolean
}

const HIGH_SUN = new THREE.Color(1, 0.8, 0.5)

const createUniforms = () => ({
  /** Smallest version of a texture the shaders may use, 1..4. */
  mipmapLevels: uniform(MAX_MIPMAP_LEVELS),
  swayTime: uniform(0),
  /** Camera section origin modulo the wind's period. */
  swayOriginMod: uniform(new THREE.Vector3()),
  gradeExposure: uniform(1),
  gradeContrast: uniform(1),
  gradeSaturation: uniform(1),
  gradeFilmic: uniform(0),
  gradeTint: uniform(new THREE.Vector3(1, 1, 1)),
  gradeShadowTint: uniform(new THREE.Vector3()),
  gradeHighlightTint: uniform(new THREE.Vector3(1, 1, 1)),
  /** Position relative to the camera's section origin -> shadow map uv and depth (0 = nearest to the sun). */
  shadowMatrix: uniform(new THREE.Matrix4()),
  /** x: strength (0 at night), y: 1 / map size, z: fade start, w: fade end (blocks from the camera). */
  shadowParams: uniform(new THREE.Vector4()),
  /** x: constant depth bias, y: largest slope bias. */
  shadowBias: uniform(new THREE.Vector2()),
  shadowNormalOffset: uniform(0),
  sunDirection: uniform(new THREE.Vector3(0, 1, 0)),
  /** What water reflects: the sky straight up and at the edge, and the sun or the moon. */
  skyZenith: uniform(new THREE.Color()),
  skyHorizon: uniform(new THREE.Color()),
  glintDirection: uniform(new THREE.Vector3(0, 1, 0)),
  glintColor: uniform(new THREE.Color(0, 0, 0)),
  /** 0: there is none. */
  glintStrength: uniform(0),
  /** Place relative to the eye, and how bright it is drawn (0 to 17, 15 is full). The ones that are not used have 0 and come last. */
  heldLights: Array.from({ length: MAX_HELD_LIGHTS }, () => uniform(new THREE.Vector4()))
})

export type BlockEffectUniforms = ReturnType<typeof createUniforms>

export class BlockEffectsGPU {
  readonly uniforms = createUniforms()
  switches: BlockEffectSwitches = {
    wavingFoliage: false,
    colorGrading: false,
    blockEmission: false,
    sunShadows: 'off',
    futuristicReveal: false,
    mipmaps: false,
    water: false,
    heldLight: false
  }
  /** Changes when the block materials have to be built again. */
  version = 0
  /** One texel per 16 px atlas tile, see `buildTileFlags`. */
  readonly tileFlags: THREE.DataTexture | undefined
  /** Set by `SunShadowsGPU` while shadows are on. */
  shadowMap: THREE.DepthTexture | undefined
  /** Built when first needed. */
  mipmaps: AtlasMipmaps | undefined

  constructor(
    atlas: Parameters<typeof buildTileFlags>[0],
    readonly atlasTexture?: THREE.Texture
  ) {
    const flags = buildTileFlags(atlas)
    if (!flags) return
    this.tileFlags = new THREE.DataTexture(flags.data as Uint8Array<ArrayBuffer>, flags.width, flags.height)
    this.tileFlags.needsUpdate = true
  }

  /** Once per frame, before the world passes are prepared. */
  sync(config: WorldRendererConfig, now: number, cameraSection: THREE.Vector3): void {
    const { colorGrading, mipmapLevels } = config
    if (mipmapLevels > 0 && !this.mipmaps && this.atlasTexture) this.mipmaps = AtlasMipmaps.of(this.atlasTexture)
    this.setSwitches({
      wavingFoliage: config.wavingGrass,
      colorGrading: colorGrading !== 'off',
      blockEmission: config.bloom && !!this.tileFlags,
      sunShadows: this.shadowMap ? config.sunShadows : 'off',
      futuristicReveal: config.futuristicReveal,
      mipmaps: mipmapLevels > 0 && !!this.mipmaps,
      water: config.waterEffects,
      heldLight: config.heldLight
    })
    const u = this.uniforms
    u.mipmapLevels.value = Math.min(mipmapLevels, MAX_MIPMAP_LEVELS)
    u.swayTime.value = wrapSwayTime(now)
    u.swayOriginMod.value.set(swayOriginMod(cameraSection.x * 16), swayOriginMod(cameraSection.y * 16), swayOriginMod(cameraSection.z * 16))
    if (colorGrading === 'off') return
    const preset = COLOR_GRADING_PRESETS[colorGrading]
    u.gradeExposure.value = preset.exposure
    u.gradeContrast.value = preset.contrast
    u.gradeSaturation.value = preset.saturation
    u.gradeFilmic.value = preset.filmic
    u.gradeTint.value.set(...preset.tint)
    u.gradeShadowTint.value.set(...preset.shadowTint)
    u.gradeHighlightTint.value.set(...preset.highlightTint)
  }

  /** Once per frame while water reflects. `sun`: the way to it, undefined when there is none. */
  setReflected({ zenith, horizon }: { zenith: THREE.Color; horizon: THREE.Color }, sun: THREE.Vector3 | undefined): void {
    const u = this.uniforms
    u.skyZenith.value.copy(zenith)
    u.skyHorizon.value.copy(horizon)
    const height = sun?.y ?? 0
    const isDay = height > 0
    if (sun) u.glintDirection.value.copy(sun).multiplyScalar(isDay ? 1 : -1)
    // neither of them shines right at the horizon, so it does not jump from one to the other
    const strength = THREE.MathUtils.smoothstep(Math.abs(height), 0.01, 0.12)
    // golden, the lower the sun the more
    if (isDay) u.glintColor.value.setRGB(1, 0.6, 0.26).lerp(HIGH_SUN, THREE.MathUtils.smoothstep(height, 0.1, 0.9))
    else u.glintColor.value.setRGB(0.62, 0.72, 0.9)
    u.glintStrength.value = strength * (isDay ? 1 : 0.22)
  }

  /** Once per frame. */
  setHeldLights(lights: readonly HeldLight[], eye: { x: number; y: number; z: number }): void {
    for (const [index, { value }] of this.uniforms.heldLights.entries()) {
      const light = lights[index]
      if (light) value.set(light.x - eye.x, light.y - eye.y, light.z - eye.z, light.level + 2)
      else value.w = 0
    }
  }

  private setSwitches(next: BlockEffectSwitches): void {
    const keys = Object.keys(next) as Array<keyof BlockEffectSwitches>
    if (keys.every(key => this.switches[key] === next[key])) return
    this.switches = next
    this.version++
  }

  dispose(): void {
    this.tileFlags?.dispose()
    this.mipmaps?.dispose()
  }
}
