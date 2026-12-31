/**
 * Sun shadows on the WebGPU renderer: one directional shadow map that follows the camera, drawn from the same GPU buffers as the
 * world. The light frame, the snapping and the rules for when the map is stale are shared with WebGL (`three/sunShadowMath.ts`).
 *
 * The casters are world passes of their own: their cull keeps the sections inside the light's box and the faces towards the sun.
 */

import * as THREE from 'three/webgpu'

import type { WorldRendererConfig } from '../graphicsBackend'
import { resolveShadowDistance, SHADOW_MAP_SIZE } from '../three/sunShadowMath'
import { SmoothTimeOfDay } from '../three/smoothTimeOfDay'
import {
  computeShadowFrame,
  shadowNeedsRerender,
  sunDirectionFromTime,
  sunShadowStrength,
  type ShadowFrame,
  type ShadowRerenderState
} from '../three/sunShadowMath'
import type { BlockEffectsGPU } from './blockEffectsGPU'
import { createCullUniforms, setFrustumPlanes } from './cullCompute'
import { runCompute, type WorldPass, type WorldPassShared } from './worldPass'

/** The light frame is computed relative to this grid: it moves rarely, and float32 never holds a world coordinate. */
const ORIGIN_GRID_SECTIONS = 16
/** Far enough to count as a direction in the cull's "can this face be seen from there" test. */
const SUN_DISTANCE = 1e6

/**
 * Clip space of `computeShadowFrame` (WebGL: y up, depth -1..1 away from the sun) to a shadow map place: uv with v down, depth 0..1.
 */
const TO_MAP = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
/** The same to WebGPU clip space with reversed depth (1 = nearest to the sun). */
const TO_CLIP = new THREE.Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -0.5, 0.5, 0, 0, 0, 1)

type CasterFactory = (shared: WorldPassShared, casterMatrix: THREE.Matrix4) => Array<WorldPass<any>>

type MapResources = { target: THREE.RenderTarget; scene: THREE.Scene; planes: THREE.StorageBufferAttribute; passes: Array<WorldPass<any>> }

export class SunShadowsGPU {
  private readonly timeOfDay = new SmoothTimeOfDay()
  private readonly sunDir = new THREE.Vector3()
  private readonly camera = new THREE.OrthographicCamera()
  private readonly cullUniforms = createCullUniforms()
  /** Section-origin-relative position -> clip space of the light, read by the caster materials. */
  private readonly casterMatrix = new THREE.Matrix4()
  /** Light matrices of the drawn map, relative to `mapOrigin`. */
  private readonly mapMatrix = new THREE.Matrix4()
  private readonly mapOrigin = new THREE.Vector3()
  private readonly tmp = new THREE.Matrix4()
  private readonly computeList: THREE.ComputeNode[] = []
  private resources: MapResources | undefined
  private last: ShadowRerenderState | undefined
  private lastFrame: ShadowFrame | undefined

  constructor(
    private readonly shared: WorldPassShared,
    private readonly effects: BlockEffectsGPU,
    private readonly createCasters: CasterFactory
  ) {}

  updateTime(time: number): void {
    this.timeOfDay.update(time, performance.now())
  }

  /** Before the effects are synced: the receiving shaders need the map to exist. */
  setEnabled(enabled: boolean): void {
    if (enabled === !!this.resources) return
    if (enabled) this.allocate()
    else this.release()
  }

  private allocate(): void {
    const depthTexture = new THREE.DepthTexture(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, THREE.UnsignedIntType)
    // compare + linear filter: every lookup is a 2x2 average in hardware
    depthTexture.compareFunction = THREE.GreaterEqualCompare
    depthTexture.minFilter = THREE.LinearFilter
    depthTexture.magFilter = THREE.LinearFilter
    // three always attaches a colour texture: as small as possible
    const target = new THREE.RenderTarget(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, { format: THREE.RedFormat, generateMipmaps: false, depthTexture })
    const scene = new THREE.Scene()
    const planes = new THREE.StorageBufferAttribute(new Float32Array(6 * 4), 4)
    const passes = this.createCasters({ ...this.shared, scene, frustumPlanes: planes, cullUniforms: this.cullUniforms }, this.casterMatrix)
    this.resources = { target, scene, planes, passes }
    this.effects.shadowMap = depthTexture
    this.last = undefined
  }

  private release(): void {
    const { resources } = this
    if (!resources) return
    this.resources = undefined
    this.effects.shadowMap = undefined
    this.effects.uniforms.shadowParams.value.x = 0
    for (const pass of resources.passes) pass.dispose()
    ;(this.shared.renderer as any)._attributes?.delete(resources.planes)
    resources.target.depthTexture?.dispose()
    resources.target.dispose()
  }

  /** The way to the sun, also without shadows. */
  sunAt(now: number): THREE.Vector3 {
    return sunDirectionFromTime(this.timeOfDay.get(now), this.sunDir)
  }

  /**
   * Once per frame, after the world passes queued their uploads and before the world is drawn.
   * `cameraSection` / `cameraFrac`: the camera's section and its place in it, as the world shaders have them.
   */
  update(config: WorldRendererConfig, now: number, focus: { x: number; y: number; z: number }, cameraSection: THREE.Vector3, cameraFrac: THREE.Vector3): void {
    if (!this.resources) return
    const u = this.effects.uniforms
    this.sunAt(now)
    const hasSun = config.defaultSkybox && config.cardinalLight !== 'nether'
    const strength = hasSun ? sunShadowStrength(this.sunDir.y) : 0
    u.shadowParams.value.x = strength
    if (strength <= 0) return

    const distance = resolveShadowDistance(config.sunShadowsDistance)
    const snap = (section: number) => Math.round(section / ORIGIN_GRID_SECTIONS) * ORIGIN_GRID_SECTIONS * 16
    const origin = { x: snap(cameraSection.x), y: snap(cameraSection.y), z: snap(cameraSection.z) }
    const frame = computeShadowFrame({ sunDir: this.sunDir, focus, renderOrigin: origin, distance, mapSize: SHADOW_MAP_SIZE, previous: this.lastFrame })
    const geometryVersion = this.resources.passes.map(pass => pass.stream.changes).join('|')
    const stale = shadowNeedsRerender(this.last, frame.key, this.sunDir, geometryVersion, now)
    if (stale) {
      this.lastFrame = frame
      this.last = { key: frame.key, sunDir: this.sunDir.clone(), geometryVersion, renderedAt: now }
      this.mapMatrix.copy(frame.lightViewProj)
      this.mapOrigin.set(origin.x, origin.y, origin.z)
      u.sunDirection.value.copy(this.sunDir)
      u.shadowParams.value.set(strength, 1 / SHADOW_MAP_SIZE, distance * 0.75, distance)
      u.shadowBias.value.set((frame.texelWorld * 0.75) / frame.depthRange, (frame.texelWorld * 4) / frame.depthRange)
      u.shadowNormalOffset.value = frame.texelWorld * 1.5
    }
    // the shaders have positions relative to the camera's section, which changes while the map stays
    this.tmp.makeTranslation(cameraSection.x * 16 - this.mapOrigin.x, cameraSection.y * 16 - this.mapOrigin.y, cameraSection.z * 16 - this.mapOrigin.z)
    const lightViewProj = this.tmp.premultiply(this.mapMatrix)
    u.shadowMatrix.value.multiplyMatrices(TO_MAP, lightViewProj)
    if (!stale) return
    this.casterMatrix.multiplyMatrices(TO_CLIP, lightViewProj)
    this.drawMap(cameraSection, cameraFrac)
  }

  private drawMap(cameraSection: THREE.Vector3, cameraFrac: THREE.Vector3): void {
    const { target, scene, planes, passes } = this.resources!
    const { renderer } = this.shared
    const c = this.cullUniforms
    c.sectionOriginRel.value.copy(cameraSection)
    c.cameraOriginFrac.value.copy(cameraFrac)
    c.cameraOffset.value.copy(this.sunDir).multiplyScalar(SUN_DISTANCE)
    // the cull's boxes are relative to the camera, the caster matrix takes positions relative to its section
    setFrustumPlanes(
      planes,
      this.tmp.makeTranslation(cameraFrac.x, cameraFrac.y, cameraFrac.z).premultiply(this.casterMatrix),
      THREE.WebGPUCoordinateSystem,
      true
    )

    for (const pass of passes) pass.prepare(false)
    for (const pass of passes) pass.cullAndFinalize(this.computeList)
    runCompute(renderer, this.computeList)
    const previousTarget = renderer.getRenderTarget()
    const previousAutoClear = renderer.autoClear
    renderer.autoClear = true
    renderer.setRenderTarget(target)
    renderer.render(scene, this.camera)
    renderer.setRenderTarget(previousTarget)
    renderer.autoClear = previousAutoClear
  }

  dispose(): void {
    this.release()
  }
}
