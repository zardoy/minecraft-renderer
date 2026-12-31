import * as THREE from 'three'
import { calculateSkyLightSimple } from '../lib/skyLight'
import type { WorldRendererCommon } from '../lib/worldrendererCommon'
import type { SceneOrigin } from './sceneOrigin'
import { sunDirectionFromTime, sunShadowStrength } from './sunShadowMath'
import { VIGNETTE_MAX_STRENGTH, easeVignette, rawLightAtEyes, vignetteTarget } from './vignetteMath'

/** The parts of the post effects both renderers share: what they need to know about a frame, and the maths on it. */

export type AntialiasingMode = 'off' | 'fxaa'

export type PostEffectSettings = {
  antialiasing: AntialiasingMode
  /** Glow around light emitting blocks (needs the block shaders to write emission, see BlockEffects.setBlockEmission). */
  bloom: boolean
  godRays: boolean
  vignette: boolean
  motionBlur: boolean
}

export const POST_EFFECTS_OFF: PostEffectSettings = {
  antialiasing: 'off',
  bloom: false,
  godRays: false,
  vignette: false,
  motionBlur: false
}

export const usesPostProcessing = (s: PostEffectSettings) => s.antialiasing !== 'off' || s.bloom || s.godRays || s.vignette || s.motionBlur

/** What the world effects need to know about the frame. */
export type PostFrameInfo = {
  camera: THREE.PerspectiveCamera
  /** World position of the camera in float64 (scene coordinates are rebased). */
  cameraWorldPosition: { x: number; y: number; z: number }
  inWater: boolean
  /** World direction towards the sun and how strongly it shines (0 at night / no sky). */
  sunDirection: THREE.Vector3
  sunStrength: number
  /** Vanilla's max(block light, sky light - night darkening) at the eyes, 0..15, undefined when not known (see vignetteMath.ts). */
  eyeLight?: number
}

export const createPostFrameInfo = (camera: THREE.PerspectiveCamera): PostFrameInfo => ({
  camera,
  cameraWorldPosition: { x: 0, y: 0, z: 0 },
  inWater: false,
  sunDirection: new THREE.Vector3(),
  sunStrength: 0
})

type PostFrameHost = Pick<WorldRendererCommon, 'worldRendererConfig' | 'playerStateReactive' | 'timeOfTheDay' | 'getLightingDebugInfo'> & {
  sceneOrigin: SceneOrigin
}

export function updatePostFrameInfo(info: PostFrameInfo, host: PostFrameHost, camera: THREE.PerspectiveCamera): PostFrameInfo {
  const cfg = host.worldRendererConfig
  info.camera = camera
  const e = camera.matrixWorld.elements
  const position = info.cameraWorldPosition
  position.x = host.sceneOrigin.toWorldX(e[12]!)
  position.y = host.sceneOrigin.toWorldY(e[13]!)
  position.z = host.sceneOrigin.toWorldZ(e[14]!)
  info.inWater = host.playerStateReactive.inWater
  sunDirectionFromTime(host.timeOfTheDay, info.sunDirection)
  const hasSun = cfg.defaultSkybox && cfg.cardinalLight !== 'nether'
  info.sunStrength = hasSun ? sunShadowStrength(info.sunDirection.y) : 0
  if (cfg.vignette) {
    const light = host.getLightingDebugInfo(position.x, position.y, position.z)
    info.eyeLight = rawLightAtEyes(light.block, light.sky, hasSun ? calculateSkyLightSimple(host.timeOfTheDay) : 15)
  }
  return info
}

/** Motion blur feels wrong past this camera move in one frame (teleport, respawn): skip the blur instead. */
const MAX_BLUR_MOVE = 4
/** Fraction of the per-frame camera motion that smears (a 180° shutter). */
export const MOTION_BLUR_SHUTTER = 0.5
export const BLOOM_INTENSITY = 0.75
/**
 * How much of the glow comes from each blurred copy of the glowing pixels: at 1/4, 1/8 and 1/16 of the resolution. The blur has the same few
 * texels at every size, so each copy reaches twice as far as the one before. The glow used to come from 1/2 and 1/4: it ended after a few
 * pixels, which looked like an outline, and the blur at 1/2 filled more pixels than all of these together.
 */
export const BLOOM_LEVELS = [0.55, 0.65, 0.8] as const

/** Sun on screen in clip space (-1..1, y up). */
export type SunOnScreen = { x: number; y: number; strength: number }

/** Maths on the frames that needs the previous one or a camera. */
export class PostFrameState {
  private prev?: { position: THREE.Vector3; quaternion: THREE.Quaternion; projection: THREE.Matrix4 }
  private vignetteLevel: number | undefined
  private vignetteAt = 0
  private readonly tmp = {
    quaternion: new THREE.Quaternion(),
    rotation: new THREE.Matrix4(),
    prevRelative: new THREE.Matrix4(),
    vec: new THREE.Vector3(),
    vec4: new THREE.Vector4()
  }

  /** Undefined when the sun is behind the camera or far off screen. */
  sunOnScreen(frame: PostFrameInfo): SunOnScreen | undefined {
    const { camera } = frame
    camera.getWorldQuaternion(this.tmp.quaternion)
    // Direction only: rotate into view space, then project.
    const view = this.tmp.vec.copy(frame.sunDirection).applyQuaternion(this.tmp.quaternion.invert())
    if (view.z >= 0) return undefined
    const clip = this.tmp.vec4.set(view.x, view.y, view.z, 0).applyMatrix4(camera.projectionMatrix)
    if (clip.w <= 0) return undefined
    const x = clip.x / clip.w
    const y = clip.y / clip.w
    const strength = 1 - THREE.MathUtils.smoothstep(Math.max(Math.abs(x), Math.abs(y)), 1, 1.8)
    return strength > 0 ? { x, y, strength } : undefined
  }

  /** Warm white high in the sky, orange near the horizon. */
  raysColor(frame: PostFrameInfo, sun: SunOnScreen, out: THREE.Color): THREE.Color {
    const low = 1 - THREE.MathUtils.smoothstep(frame.sunDirection.y, 0.05, 0.5)
    return out.setRGB(1, 0.85 - 0.25 * low, 0.65 - 0.35 * low).multiplyScalar(0.55 * sun.strength * frame.sunStrength)
  }

  /**
   * Current view space → previous frame clip space, both relative to the current camera position (float64 world
   * coordinates subtracted on the CPU). Undefined on the first frame and after a teleport.
   */
  motionBlurMatrix(frame: PostFrameInfo): THREE.Matrix4 | undefined {
    const { camera } = frame
    const position = new THREE.Vector3(frame.cameraWorldPosition.x, frame.cameraWorldPosition.y, frame.cameraWorldPosition.z)
    const quaternion = camera.getWorldQuaternion(new THREE.Quaternion())
    const previous = this.prev
    this.prev = { position, quaternion, projection: camera.projectionMatrix.clone() }
    if (!previous || previous.position.distanceTo(position) > MAX_BLUR_MOVE) return undefined
    const rotation = this.tmp.rotation.makeRotationFromQuaternion(quaternion)
    const prevRelative = this.tmp.prevRelative.compose(previous.position.clone().sub(position), previous.quaternion, new THREE.Vector3(1, 1, 1))
    return previous.projection.clone().multiply(prevRelative.invert()).multiply(rotation)
  }

  /** Vanilla eases the vignette towards "how dark it is here" over seconds; the first value is taken as it is. */
  updateVignette(eyeLight: number | undefined): void {
    const now = performance.now()
    const target = vignetteTarget(eyeLight)
    this.vignetteLevel = this.vignetteLevel === undefined ? target : easeVignette(this.vignetteLevel, target, now - this.vignetteAt)
    this.vignetteAt = now
  }

  /** How much the screen edges darken, 0..1. */
  get vignette(): number {
    return VIGNETTE_MAX_STRENGTH * (this.vignetteLevel ?? 0)
  }

  /** Effects went off: the next blur starts without a previous camera. */
  reset(): void {
    this.prev = undefined
  }
}
