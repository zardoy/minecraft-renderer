import * as THREE from 'three'
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import {
  BLOOM_INTENSITY,
  BLOOM_LEVELS,
  MOTION_BLUR_SHUTTER,
  POST_EFFECTS_OFF,
  PostFrameState,
  usesPostProcessing,
  type PostEffectSettings,
  type PostFrameInfo
} from '../three/postFrame'
import {
  BLOOM_PREFILTER_FRAGMENT,
  BLUR_FRAGMENT,
  DOWNSAMPLE_FRAGMENT,
  FINAL_FRAGMENT,
  FULLSCREEN_VERTEX,
  GOD_RAYS_FRAGMENT,
  WORLD_COMPOSITE_FRAGMENT
} from '../three/shaders/postEffectsGlsl'

/** Effects of the final pass (whole frame, hand included). */
const usesFinalPass = (s: PostEffectSettings) => s.vignette

/** The block shaders must write light emission into the frame alpha. */
export const needsBlockEmission = (s: PostEffectSettings) => s.bloom

type PassMaterial = THREE.ShaderMaterial & { uniforms: Record<string, THREE.IUniform> }

const createPassMaterial = (name: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>): PassMaterial =>
  new THREE.ShaderMaterial({
    name,
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader,
    uniforms,
    glslVersion: THREE.GLSL3,
    // The canvas / targets depth is unrelated to these passes, never test or write it.
    depthTest: false,
    depthWrite: false
  }) as PassMaterial

const setDefines = (material: THREE.ShaderMaterial, wanted: Record<string, boolean>) => {
  let changed = false
  const defines = { ...material.defines }
  for (const [name, on] of Object.entries(wanted)) {
    if (on === name in defines) continue
    changed = true
    if (on) defines[name] = ''
    else delete defines[name]
  }
  if (changed) {
    material.defines = defines
    material.needsUpdate = true
  }
}

const colorTarget = (width: number, height: number, depthBuffer = false) =>
  new THREE.WebGLRenderTarget(width, height, {
    type: THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
    depthBuffer
  })

/**
 * Screen-space post effects.
 *
 * Frame flow when anything is on:
 * 1. `begin`: the world renders into `scene` (colour + depth texture, drawing buffer size).
 * 2. `afterWorld`: world effects (bloom, god rays, motion blur, distortion) composite `scene` into `world`, which then
 *    stays bound so the hand and waypoints draw on top, crisp. Without world effects the hand draws into `scene`.
 * 3. `end`: colour grading + vignette, then FXAA, to the canvas.
 *
 * Targets have the drawing buffer size, so viewports set by the hand pass (`renderer.setViewport`, canvas pixels ×
 * pixel ratio) still land in the right place, and log depth works as on the canvas. Colour management is off and the
 * output linear, so a target holds exactly what the canvas would.
 *
 * Off: `begin` returns without touching the renderer and every target is released, zero cost.
 */
export class PostProcessing {
  private scene?: THREE.WebGLRenderTarget
  private world?: THREE.WebGLRenderTarget
  private final?: THREE.WebGLRenderTarget
  /** The glowing pixels at half resolution, not blurred. */
  private glow?: THREE.WebGLRenderTarget
  /** The blurred result and a scratch target per level, each half the size of the one before. */
  private bloom?: Array<[THREE.WebGLRenderTarget, THREE.WebGLRenderTarget]>
  private rays?: THREE.WebGLRenderTarget
  private readonly materials = new Map<string, PassMaterial>()
  private quad?: FullScreenQuad
  private settings: PostEffectSettings = POST_EFFECTS_OFF
  private active = false
  private worldComposited = false
  private readonly size = new THREE.Vector2()
  private readonly frameState = new PostFrameState()

  /** True when the frame now renders offscreen: `afterWorld` and `end` must follow. */
  begin(renderer: THREE.WebGLRenderer, settings: PostEffectSettings): boolean {
    this.settings = settings
    if (!usesPostProcessing(settings) || renderer.xr.isPresenting) {
      if (this.scene) this.dispose()
      return false
    }
    renderer.getDrawingBufferSize(this.size)
    if (this.size.x === 0 || this.size.y === 0) return false
    this.resize(this.size.x, this.size.y)
    renderer.setRenderTarget(this.scene!)
    this.active = true
    this.worldComposited = false
    return true
  }

  /** After the world pass, before hand / overlays. */
  afterWorld(renderer: THREE.WebGLRenderer, frame: PostFrameInfo): void {
    if (!this.active) return
    const s = this.settings
    if (s.vignette) this.frameState.updateVignette(frame.eyeLight)
    const rays = s.godRays && !frame.inWater && frame.sunStrength > 0 ? this.frameState.sunOnScreen(frame) : undefined
    const blur = s.motionBlur ? this.frameState.motionBlurMatrix(frame) : undefined
    if (!s.bloom && !rays && !blur) return

    const scene = this.scene!
    this.world ??= colorTarget(scene.width, scene.height, true)
    if (this.world.width !== scene.width || this.world.height !== scene.height) this.world.setSize(scene.width, scene.height)
    const world = this.world
    const composite = this.material('composite', WORLD_COMPOSITE_FRAGMENT, {
      tScene: { value: null },
      tDepth: { value: null },
      sceneTexel: { value: new THREE.Vector2() },
      viewToPrevClip: { value: new THREE.Matrix4() },
      projectionScale: { value: new THREE.Vector2() },
      logFar: { value: 1 },
      blurScale: { value: MOTION_BLUR_SHUTTER },
      tBloom: { value: [] as THREE.Texture[] },
      bloomIntensity: { value: BLOOM_INTENSITY },
      tRays: { value: null },
      raysColor: { value: new THREE.Color() }
    })
    setDefines(composite, { MOTION_BLUR: !!blur, BLOOM: s.bloom, GOD_RAYS: !!rays })
    const u = composite.uniforms
    u.tScene!.value = scene.texture
    u.tDepth!.value = scene.depthTexture
    u.sceneTexel!.value.set(1 / scene.width, 1 / scene.height)

    if (s.bloom) this.renderBloom(renderer)
    if (blur) {
      u.viewToPrevClip!.value.copy(blur)
      u.projectionScale!.value.set(frame.camera.projectionMatrix.elements[0], frame.camera.projectionMatrix.elements[5])
      u.logFar!.value = Math.log2(frame.camera.far + 1)
    }
    if (rays) {
      this.renderRays(renderer, rays.x * 0.5 + 0.5, rays.y * 0.5 + 0.5)
      this.frameState.raysColor(frame, rays, u.raysColor!.value)
    }
    if (s.bloom) u.tBloom!.value = this.bloom!.map(([level]) => level.texture)
    u.tRays!.value = this.rays?.texture ?? null

    this.drawPass(renderer, composite, world)
    // Hand and overlays draw on top with their own depth.
    renderer.setRenderTarget(world)
    renderer.clearDepth()
    this.worldComposited = true
  }

  /** Grading / vignette / FXAA of the whole frame to the canvas. */
  end(renderer: THREE.WebGLRenderer): void {
    if (!this.active) return
    this.active = false
    const s = this.settings
    const source = this.worldComposited ? this.world! : this.scene!
    const aa = s.antialiasing === 'fxaa'
    let input = source
    if (usesFinalPass(s) || !aa) {
      const final = this.finalMaterial()
      final.uniforms.tSource!.value = input.texture
      final.uniforms.aspect!.value = input.width / input.height
      const output = aa ? this.final! : null
      this.drawPass(renderer, final, output)
      if (output) input = output
    }
    if (aa) {
      const fxaa = this.material('fxaa', FXAAShader.fragmentShader, THREE.UniformsUtils.clone(FXAAShader.uniforms), FXAAShader.vertexShader)
      fxaa.uniforms.tDiffuse!.value = input.texture
      ;(fxaa.uniforms.resolution!.value as THREE.Vector2).set(1 / input.width, 1 / input.height)
      this.drawPass(renderer, fxaa, null)
    }
  }

  dispose(): void {
    for (const target of this.targets()) target.dispose()
    this.scene = this.world = this.final = this.rays = undefined
    this.glow = undefined
    this.bloom = undefined
    for (const material of this.materials.values()) material.dispose()
    this.materials.clear()
    this.quad?.dispose()
    this.quad = undefined
    this.frameState.reset()
    this.active = false
  }

  private targets(): THREE.WebGLRenderTarget[] {
    return [this.scene, this.world, this.final, this.rays, this.glow, ...(this.bloom ?? []).flat()].filter((t): t is THREE.WebGLRenderTarget => !!t)
  }

  private resize(width: number, height: number): void {
    const s = this.settings
    if (!this.scene) {
      this.scene = colorTarget(width, height, true)
      this.scene.depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType)
      this.scene.texture.name = 'postScene'
    }
    if (usesFinalPass(s) && s.antialiasing === 'fxaa') this.final ??= colorTarget(width, height)
    if (s.bloom) this.glow ??= colorTarget(1, 1)
    if (s.bloom) this.bloom ??= BLOOM_LEVELS.map(() => [colorTarget(1, 1), colorTarget(1, 1)])
    if (s.godRays) this.rays ??= colorTarget(1, 1)
    const fit = (target: THREE.WebGLRenderTarget | undefined, w: number, h: number) => {
      if (target && (target.width !== w || target.height !== h)) target.setSize(w, h)
    }
    for (const target of [this.scene, this.final]) fit(target, width, height)
    const part = (v: number, divisor: number) => Math.max(1, Math.ceil(v / divisor))
    for (const [i, pair] of (this.bloom ?? []).entries()) {
      for (const target of pair) fit(target, part(width, 2 ** (i + 2)), part(height, 2 ** (i + 2)))
    }
    for (const target of [this.glow, this.rays]) fit(target, part(width, 2), part(height, 2))
  }

  private renderBloom(renderer: THREE.WebGLRenderer): void {
    const scene = this.scene!
    const prefilter = this.material('bloomPrefilter', BLOOM_PREFILTER_FRAGMENT, {
      tScene: { value: null },
      tDepth: { value: null },
      sceneTexel: { value: new THREE.Vector2() }
    })
    prefilter.uniforms.tScene!.value = scene.texture
    prefilter.uniforms.tDepth!.value = scene.depthTexture
    prefilter.uniforms.sceneTexel!.value.set(1 / scene.width, 1 / scene.height)
    const down = this.material('downsample', DOWNSAMPLE_FRAGMENT, { tSource: { value: null }, sourceTexel: { value: new THREE.Vector2() } })
    this.drawPass(renderer, prefilter, this.glow!)
    let previous = this.glow!
    for (const [level, scratch] of this.bloom!) {
      down.uniforms.tSource!.value = previous.texture
      down.uniforms.sourceTexel!.value.set(1 / previous.width, 1 / previous.height)
      this.drawPass(renderer, down, level)
      this.blur(renderer, level, scratch)
      previous = level
    }
  }

  /** Separable blur of `target` in place (via `scratch`). */
  private blur(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget, scratch: THREE.WebGLRenderTarget): void {
    const blur = this.material('blur', BLUR_FRAGMENT, { tSource: { value: null }, direction: { value: new THREE.Vector2() } })
    blur.uniforms.tSource!.value = target.texture
    blur.uniforms.direction!.value.set(1 / target.width, 0)
    this.drawPass(renderer, blur, scratch)
    blur.uniforms.tSource!.value = scratch.texture
    blur.uniforms.direction!.value.set(0, 1 / target.height)
    this.drawPass(renderer, blur, target)
  }

  private renderRays(renderer: THREE.WebGLRenderer, sunU: number, sunV: number): void {
    const scene = this.scene!
    const rays = this.material('godRays', GOD_RAYS_FRAGMENT, { tDepth: { value: null }, sunUv: { value: new THREE.Vector2() }, aspect: { value: 1 } })
    rays.uniforms.tDepth!.value = scene.depthTexture
    rays.uniforms.sunUv!.value.set(sunU, sunV)
    rays.uniforms.aspect!.value = scene.width / scene.height
    this.drawPass(renderer, rays, this.rays!)
  }

  private finalMaterial(): PassMaterial {
    const s = this.settings
    const final = this.material('final', FINAL_FRAGMENT, {
      tSource: { value: null },
      aspect: { value: 1 },
      vignette: { value: 0 }
    })
    final.uniforms.vignette!.value = this.frameState.vignette
    setDefines(final, { VIGNETTE: s.vignette })
    return final
  }

  private material(key: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>, vertexShader?: string): PassMaterial {
    let material = this.materials.get(key)
    if (!material) {
      material = vertexShader
        ? (new THREE.ShaderMaterial({ name: key, vertexShader, fragmentShader, uniforms, depthTest: false, depthWrite: false }) as PassMaterial)
        : createPassMaterial(key, fragmentShader, uniforms)
      this.materials.set(key, material)
    }
    return material
  }

  private drawPass(renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quad ??= new FullScreenQuad()
    this.quad.material = material
    renderer.setRenderTarget(target)
    this.quad.render(renderer)
  }
}
