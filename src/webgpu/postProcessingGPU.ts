/**
 * Screen-space post effects on WebGPU, the counterpart of `three/postProcessing.ts` with the same frame flow and looks:
 *
 * 1. `begin`: the world is drawn into `scene` (colour + depth, drawing buffer size).
 * 2. `afterWorld`: bloom, god rays and motion blur composite `scene` into `world`, where the hand then goes on top, crisp.
 * 3. `end`: vignette, then FXAA, to the canvas.
 *
 * Off: nothing here touches the renderer and every target is released.
 */

import * as THREE from 'three/webgpu'
import { Fn, clamp, dot, exp, float, length, max, mix, select, smoothstep, step, texture, textureSize, uniform, uv, vec2, vec3, vec4 } from 'three/tsl'
import { fxaa } from 'three/examples/jsm/tsl/display/FXAANode.js'

import {
  BLOOM_INTENSITY,
  BLOOM_LEVELS,
  MOTION_BLUR_SHUTTER,
  PostFrameState,
  usesPostProcessing,
  type PostEffectSettings,
  type PostFrameInfo
} from '../three/postFrame'
import { EMISSION_SCALE } from '../three/shaders/blockEmissionGlsl'
import { GOD_RAYS_SAMPLES, MOTION_BLUR_SAMPLES } from '../three/shaders/postEffectsGlsl'
import { pixelNoise } from './shaders/blockEffectsNode'
import { ivec2n, node } from './shaders/tslCompat'

/** Reversed depth: the sky, where nothing was drawn, is 0. Terrain 50 000 blocks away is still above this. */
const SKY_DEPTH = 1e-6

const colorTarget = (depthBuffer = false) => new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, generateMipmaps: false, depthBuffer })

const createTargets = () => {
  const scene = colorTarget(true)
  scene.depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType)
  return {
    scene,
    world: colorTarget(true),
    final: colorTarget(),
    /** The glowing pixels at half resolution, not blurred. */
    glow: colorTarget(),
    /** The blurred result and a scratch target per level, each half the size of the one before. */
    bloom: BLOOM_LEVELS.map(() => [colorTarget(), colorTarget()] as const),
    rays: colorTarget()
  }
}
type Targets = ReturnType<typeof createTargets>

const texelSize = (target: THREE.RenderTarget): any => vec2(1).div(vec2(node(textureSize)(texture(target.texture))))
const read = (target: THREE.RenderTarget, at: any): any => texture(target.texture, at)
/** Depth of the pixel under `at` (no filtering: averages of depths mean nothing). */
const readDepth = (target: THREE.RenderTarget, at: any): any => {
  const depth = texture(target.depthTexture!)
  const size = vec2(node(textureSize)(depth))
  return node(depth.load(ivec2n(clamp(at, 0, 0.99999).mul(size)))).r
}
const isSky = (depth: any): any => step(depth, SKY_DEPTH)

const createUniforms = () => ({
  sunUv: uniform(new THREE.Vector2()),
  aspect: uniform(1),
  raysColor: uniform(new THREE.Color()),
  viewToPrevClip: uniform(new THREE.Matrix4()),
  /** projectionMatrix [0][0], [1][1], [2][2], [3][2]: from a depth value back to a place in view space. */
  projection: uniform(new THREE.Vector4()),
  vignette: uniform(0)
})
type Uniforms = ReturnType<typeof createUniforms>

/** Half resolution: 2x2 average of the glowing part of the frame (its alpha, see `emissionAlpha`), sky excluded. */
const bloomSource = (scene: THREE.RenderTarget) =>
  Fn(() => {
    const h = texelSize(scene).mul(0.5).toVar()
    let sum: any = vec3(0)
    for (const [x, y] of BOX) {
      const at = node(uv())
        .add(h.mul(vec2(x, y)))
        .toVar()
      const color = read(scene, at).toVar()
      const emission = clamp(float(1).sub(color.a).div(EMISSION_SCALE), 0, 1)
      sum = sum.add(color.rgb.mul(emission).mul(float(1).sub(isSky(readDepth(scene, at)))))
    }
    return vec4(sum.mul(0.25), 1)
  })()

const BOX = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1]
] as const

const downsample = (source: THREE.RenderTarget) =>
  Fn(() => {
    const h = texelSize(source).mul(0.5).toVar()
    let sum: any = vec3(0)
    for (const [x, y] of BOX) sum = sum.add(read(source, node(uv()).add(h.mul(vec2(x, y)))).rgb)
    return vec4(sum.mul(0.25), 1)
  })()

/** One axis of a 9 tap gaussian, 5 lookups with linear filtering. */
const blur = (source: THREE.RenderTarget, x: number, y: number) =>
  Fn(() => {
    const direction = texelSize(source).mul(vec2(x, y)).toVar()
    let sum: any = read(source, uv()).rgb.mul(0.227027027)
    for (const [offset, weight] of [
      [1.3846153846, 0.3162162162],
      [3.2307692308, 0.0702702703]
    ] as const) {
      for (const sign of [1, -1]) sum = sum.add(read(source, node(uv()).add(direction.mul(offset * sign))).rgb.mul(weight))
    }
    return vec4(sum, 1)
  })()

/** Half resolution: from the pixel towards the sun on screen, adding up sky near the sun (what has depth blocks the rays). */
const godRays = (scene: THREE.RenderTarget, u: Uniforms) =>
  Fn(() => {
    const stepUv = node(u.sunUv).sub(uv()).div(GOD_RAYS_SAMPLES).toVar()
    const start = node(uv()).add(stepUv.mul(pixelNoise())).toVar()
    let sum: any = float(0)
    for (let i = 0; i < GOD_RAYS_SAMPLES; i++) {
      const at = start.add(stepUv.mul(i)).toVar()
      const glow = max(0, float(1).sub(length(at.sub(u.sunUv).mul(vec2(u.aspect, 1))).div(0.45))).toVar()
      sum = sum.add(
        isSky(readDepth(scene, at))
          .mul(glow)
          .mul(glow)
          .mul(0.95 ** i)
      )
    }
    return vec4(vec3(sum.div(GOD_RAYS_SAMPLES)), 1)
  })()

const LUMA = [0.2126, 0.7152, 0.0722] as const
const KNEE = 0.85

type CompositeParts = { blur: boolean; bloom: boolean; rays: boolean }

const composite = (t: Targets, u: Uniforms, parts: CompositeParts) =>
  Fn(() => {
    const at = node(uv())
    const color = vec3(0).toVar()
    if (parts.blur) {
      // where this pixel was with the previous camera (the world does not move): its speed on screen
      const depth = readDepth(t.scene, at)
      const viewDepth = max(u.projection.w.div(depth.add(u.projection.z)), 0).toVar()
      const ndc = vec2(at.x.mul(2).sub(1), float(1).sub(at.y.mul(2)))
      const viewPos = vec4(ndc.x.mul(viewDepth).div(u.projection.x), ndc.y.mul(viewDepth).div(u.projection.y), viewDepth.negate(), 1)
      const prev = node(u.viewToPrevClip).mul(viewPos).toVar()
      const prevUv = vec2(prev.x.div(prev.w).mul(0.5).add(0.5), float(0.5).sub(prev.y.div(prev.w).mul(0.5)))
      const velocity = node(select(prev.w.greaterThan(0), at.sub(prevUv), vec2(0))).mul(MOTION_BLUR_SHUTTER)
      const speed = length(velocity).toVar()
      const limited = velocity.mul(select(speed.greaterThan(0.04), float(0.04).div(speed), float(1))).toVar()
      const start = pixelNoise().sub(0.5).toVar()
      const texel = texelSize(t.scene).toVar()
      for (let i = 0; i < MOTION_BLUR_SAMPLES; i++) {
        const offset = start.add(i).div(MOTION_BLUR_SAMPLES).sub(0.5)
        color.addAssign(read(t.scene, clamp(at.add(limited.mul(offset)), texel, vec2(1).sub(texel))).rgb)
      }
      color.divAssign(MOTION_BLUR_SAMPLES)
    } else {
      color.assign(read(t.scene, at).rgb)
    }
    if (parts.bloom) {
      let sum: any = vec3(0)
      for (const [i, weight] of BLOOM_LEVELS.entries()) sum = sum.add(read(t.bloom[i]![0], at).rgb.mul(weight))
      const glow = sum.mul(BLOOM_INTENSITY).toVar()
      // keep the glow colourful instead of washing out to white
      color.addAssign(mix(vec3(dot(glow, vec3(...LUMA))), glow, 1.2))
      // soft shoulder on the brightest channel: highlights roll off but keep their hue and texture
      const peak = max(color.r, max(color.g, color.b)).toVar()
      const rolled = float(1)
        .sub(
          exp(
            peak
              .sub(KNEE)
              .div(1 - KNEE)
              .negate()
          )
        )
        .mul(1 - KNEE)
        .add(KNEE)
        .div(max(peak, 1e-4))
      color.mulAssign(select(peak.greaterThan(KNEE), rolled, float(1)))
    }
    if (parts.rays) color.addAssign(node(u.raysColor).mul(read(t.rays, at).r))
    return vec4(color, 1)
  })()

const finalPass = (source: THREE.RenderTarget, u: Uniforms) =>
  Fn(() => {
    const distance = length(node(uv()).sub(0.5).mul(vec2(u.aspect, 1)))
    const shade = float(1).sub(u.vignette.mul(smoothstep(0.35, 0.95, distance)))
    return vec4(read(source, uv()).rgb.mul(shade), 1)
  })()

const antialias = (source: THREE.RenderTarget) => vec4(node(fxaa(texture(source.texture) as any)).rgb, 1)

export class PostProcessingGPU {
  private targets: Targets | undefined
  private readonly uniforms = createUniforms()
  private readonly quads = new Map<string, THREE.QuadMesh>()
  private readonly frameState = new PostFrameState()
  private readonly size = new THREE.Vector2()
  private settings: PostEffectSettings | undefined
  /** Where the world and the hand are after `afterWorld`; undefined outside a frame with effects. */
  private frame: THREE.RenderTarget | undefined

  constructor(private readonly renderer: THREE.WebGPURenderer) {}

  /** True when the frame now goes offscreen: `afterWorld` and `end` must follow. */
  begin(settings: PostEffectSettings): boolean {
    this.settings = settings
    if (!usesPostProcessing(settings)) {
      if (this.targets) this.dispose()
      return false
    }
    const { x: width, y: height } = this.renderer.getDrawingBufferSize(this.size)
    if (width === 0 || height === 0) return false
    this.targets ??= createTargets()
    this.resize(this.targets, width, height)
    this.uniforms.aspect.value = width / height
    this.frame = this.targets.scene
    this.renderer.setRenderTarget(this.frame)
    return true
  }

  /** After the world, before the hand. */
  afterWorld(info: PostFrameInfo): void {
    const { frame, targets, settings, uniforms: u, renderer } = this
    if (!frame || !targets || !settings) return
    if (settings.vignette) this.frameState.updateVignette(info.eyeLight)
    const sun = settings.godRays && !info.inWater && info.sunStrength > 0 ? this.frameState.sunOnScreen(info) : undefined
    const blurMatrix = settings.motionBlur ? this.frameState.motionBlurMatrix(info) : undefined
    if (!settings.bloom && !sun && !blurMatrix) return

    if (settings.bloom) {
      this.draw('bloomSource', targets.glow, () => bloomSource(targets.scene))
      for (const [i, [level, scratch]] of targets.bloom.entries()) {
        this.draw(`bloom ${i}`, level, () => downsample(i === 0 ? targets.glow : targets.bloom[i - 1]![0]))
        this.draw(`bloom ${i} blur x`, scratch, () => blur(level, 1, 0))
        this.draw(`bloom ${i} blur y`, level, () => blur(scratch, 0, 1))
      }
    }
    if (sun) {
      u.sunUv.value.set(sun.x * 0.5 + 0.5, 0.5 - sun.y * 0.5)
      this.frameState.raysColor(info, sun, u.raysColor.value)
      this.draw('rays', targets.rays, () => godRays(targets.scene, u))
    }
    if (blurMatrix) {
      const e = info.camera.projectionMatrix.elements
      u.viewToPrevClip.value.copy(blurMatrix)
      u.projection.value.set(e[0]!, e[5]!, e[10]!, e[14]!)
    }
    const parts: CompositeParts = { blur: !!blurMatrix, bloom: settings.bloom, rays: !!sun }
    this.draw(`composite ${JSON.stringify(parts)}`, targets.world, () => composite(targets, u, parts))
    this.frame = targets.world
    renderer.setRenderTarget(this.frame)
  }

  /** Vignette and FXAA of the whole frame, to the canvas. */
  end(): void {
    const { targets, settings } = this
    let { frame } = this
    if (!frame || !targets || !settings) return
    this.frame = undefined
    const name = frame === targets.world ? 'world' : 'scene'
    const source = frame
    const aa = settings.antialiasing === 'fxaa'
    this.uniforms.vignette.value = settings.vignette ? this.frameState.vignette : 0
    if (settings.vignette || !aa) {
      this.draw(`final ${name}`, aa ? targets.final : null, () => finalPass(source, this.uniforms))
      if (!aa) return
      frame = targets.final
    }
    const input = frame
    this.draw(`fxaa ${settings.vignette ? 'final' : name}`, null, () => antialias(input))
  }

  dispose(): void {
    const { targets } = this
    if (targets) {
      targets.scene.depthTexture?.dispose()
      for (const target of Object.values(targets).flat(2)) target.dispose()
    }
    for (const quad of this.quads.values()) (quad.material as THREE.Material).dispose()
    this.quads.clear()
    this.targets = undefined
    this.frame = undefined
    this.frameState.reset()
  }

  private resize(t: Targets, width: number, height: number): void {
    const fit = (target: THREE.RenderTarget, scale: number) => target.setSize(Math.max(1, Math.ceil(width / scale)), Math.max(1, Math.ceil(height / scale)))
    for (const target of [t.scene, t.world, t.final]) fit(target, 1)
    for (const target of [t.glow, t.rays]) fit(target, 2)
    for (const [i, pair] of t.bloom.entries()) for (const target of pair) fit(target, 2 ** (i + 2))
  }

  private draw(name: string, target: THREE.RenderTarget | null, createOutput: () => any): void {
    let quad = this.quads.get(name)
    if (!quad) {
      const material = new THREE.NodeMaterial()
      material.name = `post ${name}`
      material.fog = false
      material.depthTest = false
      material.depthWrite = false
      material.fragmentNode = createOutput()
      quad = new THREE.QuadMesh(material)
      this.quads.set(name, quad)
    }
    this.renderer.autoClear = true
    this.renderer.setRenderTarget(target)
    quad.render(this.renderer)
  }
}
