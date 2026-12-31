/**
 * WebGPU frame for the world geometry.
 *
 * Per frame, for each stream (cubes, quads, blended quads):
 *   1. queue the changed ranges of the section buffers for upload
 *   2. cull compute: frustum + face-direction test per section, compacted visible list
 *   3. finalize compute: draw args from the visible count
 * then one render: one indexed indirect draw per stream. With depth culling the opaque streams go through 2, 3 and the render twice,
 * see `drawInTwoSteps`.
 *
 * Per-frame CPU work does not depend on how many sections are loaded: the CPU uploads what
 * changed, a few uniforms and the frustum planes, and issues the same handful of commands.
 */

import * as THREE from 'three/webgpu'

import { GlobalBlockBufferGPU } from './globalBlockBufferGPU'
import { type AtlasTile, GlobalLegacyBufferGPU } from './globalLegacyBufferGPU'
import { gpuStorageHost } from './gpuStorage'
import { createChunkIndex, createCullUniforms, updateFrustumPlanes } from './cullCompute'
import { createCubeBlockNodeMaterial, createCubeBlockUniforms } from './shaders/cubeBlockNode'
import { createFogDirections } from './shaders/fogNode'
import { createLegacyBlockNodeMaterial, createLegacyBlockUniforms } from './shaders/legacyBlockNode'
import { detectWebGpuSupport, maxFacesForLimits, type WebGpuSupport } from './capabilities'
import { WorldPass, runCompute } from './worldPass'
import { DepthPyramid } from './depthPyramid'
import { DepthCullGate, type DepthCullMode } from './depthCullGate'
import { GpuTimer } from './gpuTimer'
import { splitCutoutFaces } from './cutoutTiles'
import { OcclusionGrid } from '../lib/occlusionGrid'
import { SKY_PLANE_RENDER_ORDER } from '../three/skyboxRenderer'
import { BlockEffectsGPU } from './blockEffectsGPU'
import { SunShadowsGPU } from './sunShadowsGPU'
import { SectionFadeGPU } from './sectionFadeGPU'
import { wantsXrAdapter } from './xr/xrSource'
import { FarLandGPU, type FarLandShared } from './farLand/farLandGPU'

export type DocumentRendererGPUOptions = {
  canvas: HTMLCanvasElement | OffscreenCanvas
  atlas: THREE.Texture
  /** Where the textures are in the atlas: which tiles are leaves or light sources. */
  atlasJson: ConstructorParameters<typeof BlockEffectsGPU>[0]
  tintPalette: THREE.Texture
  /** 1 for every atlas tile with holes, see `cutoutTiles.ts`. */
  cutoutTiles: Uint8Array
  /** Expected faces at the start (render distance estimate), to avoid early growth. */
  initialCapacityFaces?: number
  antialias?: boolean
}

export type FrameStats = {
  cpuFrameMs: number
  /** Visible items per stream, read back from the GPU every few frames. */
  visibleFaces: number
  visibleQuads: number
  visibleBlendQuads: number
  usedFaces: number
  capacityFaces: number
  usedQuads: number
  usedBlendQuads: number
  sectionCount: number
}

/**
 * The shared modules (the hand in portrait) set viewports the WebGL way: y counts from the bottom, and it applies to whatever is bound.
 * three's WebGPU renderer counts from the top and only means the canvas.
 */
function useWebGLViewports(renderer: THREE.WebGPURenderer): void {
  const setCanvasViewport = renderer.setViewport.bind(renderer) as (x: number, y: number, width: number, height: number) => void
  const size = new THREE.Vector2()
  renderer.setViewport = (x: any, y = 0, width = 0, height = 0) => {
    const top = renderer.getSize(size).height - y - height
    const target = renderer.getRenderTarget()
    const ratio = renderer.getPixelRatio()
    if (target) target.viewport.set(x * ratio, top * ratio, width * ratio, height * ratio)
    else setCanvasViewport(x, top, width, height)
  }
}

function waterTileOf({ textures, suSv = 0 }: DocumentRendererGPUOptions['atlasJson']): AtlasTile | undefined {
  const tile = textures.water_still
  return tile && { u: tile.u, v: tile.v, su: tile.su ?? suSv, sv: tile.sv ?? suSv }
}

/** three's renderer the way this backend uses it, for the world and for the menu background. */
export async function createWebGPURenderer(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  support: Extract<WebGpuSupport, { supported: true }>,
  antialias = false
): Promise<THREE.WebGPURenderer> {
  const renderer = new THREE.WebGPURenderer({
    canvas: canvas as HTMLCanvasElement,
    antialias: antialias,
    // far terrain at high render distance: depth precision where the default would z-fight
    reversedDepthBuffer: true,
    // the defaults (128 MiB bindings) are far below what a large world needs
    requiredLimits: {
      maxStorageBufferBindingSize: support.limits.maxStorageBufferBindingSize,
      maxBufferSize: support.limits.maxBufferSize,
      maxStorageBuffersPerShaderStage: support.limits.maxStorageBuffersPerShaderStage
    }
  } as any)
  // three asks for the adapter by this flag: only a device made for it can draw into a headset. The session itself is ours (`xr/`)
  renderer.xr.enabled = await wantsXrAdapter()
  await renderer.init()
  renderer.xr.enabled = false
  // shaders output display values already (same as the WebGL path)
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace
  useWebGLViewports(renderer)
  return renderer
}

export class DocumentRendererGPU {
  readonly scene = new THREE.Scene()
  readonly camera = new THREE.PerspectiveCamera(75, 1, 0.05, 4096)
  readonly blocks: GlobalBlockBufferGPU
  /** Full-block faces whose texture has holes (leaves, grass overlay): drawn with a discarding shader. */
  readonly cutoutBlocks: GlobalBlockBufferGPU
  private readonly cutoutTiles: Uint8Array
  readonly legacy: GlobalLegacyBufferGPU
  readonly blend: GlobalLegacyBufferGPU

  readonly cullUniforms = createCullUniforms()
  readonly fogDirections = createFogDirections()
  readonly cubeUniforms = createCubeBlockUniforms(this.fogDirections)
  readonly legacyUniforms = createLegacyBlockUniforms(this.fogDirections)
  readonly blendUniforms = createLegacyBlockUniforms(this.fogDirections)

  /** Which sections the camera can see into (Smart Cull); fed by the world renderer, read by the cull passes. */
  readonly occlusion = new OcclusionGrid()
  private readonly occlusionMasks = new THREE.StorageBufferAttribute(this.occlusion.hidden, 1)
  private uploadedOcclusion = 0

  /** Leave out what is behind nearer blocks; `auto` = while that saves more than it costs. */
  depthCulling: DepthCullMode = 'auto'
  readonly depthCullGate = new DepthCullGate()
  private readonly depthPyramid: DepthPyramid

  private readonly frustumPlanes = new THREE.StorageBufferAttribute(new Float32Array(6 * 4), 4)
  private readonly cubePass: WorldPass<GlobalBlockBufferGPU>
  private readonly cutoutCubePass: WorldPass<GlobalBlockBufferGPU>
  private readonly legacyPass: WorldPass<GlobalLegacyBufferGPU>
  private readonly blendPass: WorldPass<GlobalLegacyBufferGPU>
  private readonly passes: Array<WorldPass<any>>
  /** Opaque sections that are still fading in, blended over the rest; only drawn while there are any. */
  private readonly fadePasses: Array<WorldPass<any>>
  readonly fade = new SectionFadeGPU()
  private fading = false
  private farLand: FarLandGPU | undefined
  private readonly farLandShared: FarLandShared

  /** Waving plants, colour grading, ...: what the block shaders do beyond lighting. */
  readonly effects: BlockEffectsGPU
  readonly sunShadows: SunShadowsGPU
  readonly atlas: THREE.Texture

  /** GPU time per pass, measured only while something reads it (F3). */
  readonly gpuTimer: GpuTimer

  /** Reused every frame. */
  private readonly computeList: THREE.ComputeNode[] = []
  private readonly sceneObjects: THREE.Object3D[] = []
  private readonly bufferSize = new THREE.Vector2()
  private readonly cssSize = new THREE.Vector2()

  private disposed = false
  /** The browser took the graphics device away: nothing can be drawn anymore. */
  private lost = false
  private frame = 0
  /** Per pass, in `passes` order. */
  private readonly visibleCounts = [0, 0, 0, 0]
  private readingStats = false
  private lastStats: FrameStats = {
    cpuFrameMs: 0,
    visibleFaces: 0,
    visibleQuads: 0,
    visibleBlendQuads: 0,
    usedFaces: 0,
    capacityFaces: 0,
    usedQuads: 0,
    usedBlendQuads: 0,
    sectionCount: 0
  }

  private constructor(
    readonly renderer: THREE.WebGPURenderer,
    readonly support: Extract<WebGpuSupport, { supported: true }>,
    opts: DocumentRendererGPUOptions
  ) {
    this.gpuTimer = new GpuTimer(renderer)
    this.effects = new BlockEffectsGPU(opts.atlasJson, opts.atlas)
    const { limits } = support
    this.cutoutTiles = opts.cutoutTiles
    this.atlas = opts.atlas
    const { effects } = this
    const storage = gpuStorageHost(renderer)
    this.blocks = new GlobalBlockBufferGPU(storage, { initialCapacityFaces: opts.initialCapacityFaces, maxCapacityFaces: maxFacesForLimits(limits) })
    this.cutoutBlocks = new GlobalBlockBufferGPU(storage, { initialCapacityFaces: 128_000, maxCapacityFaces: maxFacesForLimits(limits) })
    const maxQuads = Math.floor(Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize) / 16 / 4)
    this.legacy = new GlobalLegacyBufferGPU(storage, { maxCapacityQuads: maxQuads, swayAtlas: opts.atlasJson })
    this.blend = new GlobalLegacyBufferGPU(storage, { initialCapacityQuads: 32_000, maxCapacityQuads: maxQuads, waterTile: waterTileOf(opts.atlasJson) })

    const shared = {
      renderer,
      storage,
      scene: this.scene,
      chunkIndex: createChunkIndex(),
      frustumPlanes: this.frustumPlanes,
      occlusion: this.occlusionMasks,
      cullUniforms: this.cullUniforms,
      effects
    }
    type CubeVariant = Pick<NonNullable<Parameters<typeof createCubeBlockNodeMaterial>[2]>, 'casterMatrix' | 'fade'>
    const cubeMaterial = (cutout: boolean, variant?: CubeVariant) => (stream: GlobalBlockBufferGPU, visible: THREE.StorageBufferAttribute) =>
      createCubeBlockNodeMaterial({ faceWords: stream.faceWords, visibleFaces: visible, atlas: opts.atlas, tintPalette: opts.tintPalette }, this.cubeUniforms, {
        cutout,
        effects,
        ...variant
      }).material
    this.depthPyramid = new DepthPyramid(renderer)
    // models may reach into the next block (flowers with an offset, big custom models), full blocks only need room for rounding
    const cubeDepth = { pyramid: this.depthPyramid, margin: 0.02 }
    const quadDepth = { pyramid: this.depthPyramid, margin: 1 }
    const { fade } = this
    const shown = { times: fade, only: false }
    this.cubePass = new WorldPass('worldCubesGPU', this.blocks, shared, cubeMaterial(false), { depthCull: cubeDepth, fade: shown })
    // after the opaque cubes: the grass block's side overlay lies on one of their faces
    this.cutoutCubePass = new WorldPass('worldCutoutCubesGPU', this.cutoutBlocks, shared, cubeMaterial(true), {
      renderOrder: 1,
      depthCull: cubeDepth,
      fade: shown
    })
    this.legacyPass = new WorldPass(
      'worldQuadsGPU',
      this.legacy,
      shared,
      (stream, visible) => createLegacyBlockNodeMaterial(stream, visible, opts.atlas, this.legacyUniforms, { effects }),
      { renderOrder: 2, depthCull: quadDepth, fade: shown }
    )
    // blended last, over the depth both opaque passes wrote
    this.blendPass = new WorldPass(
      'worldBlendGPU',
      this.blend,
      shared,
      (stream, visible) => createLegacyBlockNodeMaterial(stream, visible, opts.atlas, this.blendUniforms, { transparent: true, effects, fade }),
      { renderOrder: 10, sorted: true, depthCull: quadDepth }
    )
    this.passes = [this.cubePass, this.cutoutCubePass, this.legacyPass, this.blendPass]
    const fadeOptions = (renderOrder: number, depthCull: typeof cubeDepth) => ({ renderOrder, sorted: true, depthCull, fade: { times: fade, only: true } })
    this.fadePasses = [
      new WorldPass('fadingCubesGPU', this.blocks, shared, cubeMaterial(false, { fade }), fadeOptions(5, cubeDepth), this.cubePass),
      new WorldPass(
        'fadingCutoutCubesGPU',
        this.cutoutBlocks,
        shared,
        cubeMaterial(true, { fade }),

        fadeOptions(6, cubeDepth),
        this.cutoutCubePass
      ),
      new WorldPass(
        'fadingQuadsGPU',
        this.legacy,
        shared,
        (stream, visible) => createLegacyBlockNodeMaterial(stream, visible, opts.atlas, this.legacyUniforms, { effects, fade }),
        fadeOptions(7, quadDepth),
        this.legacyPass
      )
    ]
    this.farLandShared = { ...shared, blockUniforms: this.cubeUniforms, pyramid: this.depthPyramid }
    // the light only sees what casts: no water or glass
    this.sunShadows = new SunShadowsGPU(shared, effects, (casterShared, casterMatrix) => [
      new WorldPass('shadowCubesGPU', this.blocks, casterShared, cubeMaterial(false, { casterMatrix })),
      new WorldPass('shadowCutoutCubesGPU', this.cutoutBlocks, casterShared, cubeMaterial(true, { casterMatrix })),
      new WorldPass('shadowQuadsGPU', this.legacy, casterShared, (stream, visible) =>
        createLegacyBlockNodeMaterial(stream, visible, opts.atlas, this.legacyUniforms, { casterMatrix })
      )
    ])
  }

  static async create(opts: DocumentRendererGPUOptions): Promise<DocumentRendererGPU> {
    const support = await detectWebGpuSupport()
    if (!support.supported) throw new Error(`WebGPU unavailable: ${support.reason}`)

    const renderer = await createWebGPURenderer(opts.canvas, support, opts.antialias)

    return new DocumentRendererGPU(renderer, support, opts)
  }

  /** In pixels that the eye can tell apart: phones have three per CSS pixel, that is finer than anyone sees. */
  get visibleHeight(): number {
    return Math.min(this.renderer.domElement.height, this.renderer.getSize(this.cssSize).height * 2)
  }

  setSize(width: number, height: number, pixelRatio = 1): void {
    this.renderer.setPixelRatio(pixelRatio)
    this.renderer.setSize(width, height, false)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  /**
   * Camera-relative origin: the integer section origin and the fractional remainder are kept
   * apart so float32 never has to hold world coordinates.
   */
  setCameraOrigin(sectionOriginRel: THREE.Vector3, originDelta: THREE.Vector3, cameraOriginFrac: THREE.Vector3): void {
    for (const u of [this.cullUniforms, this.cubeUniforms, this.legacyUniforms, this.blendUniforms]) {
      u.sectionOriginRel.value.copy(sectionOriginRel)
      u.originDelta.value.copy(originDelta)
      u.cameraOriginFrac.value.copy(cameraOriginFrac)
    }
  }

  setSkyLevel(value: number): void {
    this.cubeUniforms.skyLevel.value = value
    this.legacyUniforms.skyLevel.value = value
    this.blendUniforms.skyLevel.value = value
  }

  /** Side and corner shading of full blocks; for everything else the mesher bakes it into the vertices. */
  setShading(theme: 'vanilla' | 'high-contrast', cardinalLight: string): void {
    this.cubeUniforms.shadingTheme.value = theme === 'high-contrast' ? 1 : 0
    this.cubeUniforms.cardinalLight.value = cardinalLight === 'nether' ? 1 : 0
  }

  /** Installs a section's full-block faces: those with holes in their texture go to their own pass. */
  installCubes(key: string, words: Uint32Array, count: number, sx: number, sy: number, sz: number): void {
    const split = splitCutoutFaces(words, count, this.cutoutTiles)
    if (!this.blocks.addSection(key, split.opaque, split.opaqueCount, sx, sy, sz)) this.blocks.removeSection(key)
    if (!this.cutoutBlocks.addSection(key, split.cutout, split.cutoutCount, sx, sy, sz)) this.cutoutBlocks.removeSection(key)
  }

  removeCubes(key: string): void {
    this.blocks.removeSection(key)
    this.cutoutBlocks.removeSection(key)
  }

  removeSection(key: string): void {
    this.removeCubes(key)
    this.legacy.removeSection(key)
    this.blend.removeSection(key)
  }

  hasSection(key: string): boolean {
    return this.blocks.hasSection(key) || this.cutoutBlocks.hasSection(key) || this.legacy.hasSection(key) || this.blend.hasSection(key)
  }

  setCulling(frustum: boolean, faceDirections: boolean): void {
    this.cullUniforms.frustumCullEnabled.value = frustum ? 1 : 0
    this.cullUniforms.faceDirectionCullEnabled.value = faceDirections ? 1 : 0
  }

  /** Once per frame: brings the hidden sections up to date for a camera in this section and turns the test on or off. */
  updateOcclusion(enabled: boolean, cameraSectionX: number, cameraSectionY: number, cameraSectionZ: number): void {
    const active = enabled && this.occlusion.usable
    this.cullUniforms.occlusionCullEnabled.value = active ? 1 : 0
    if (!active) return
    this.occlusion.update(cameraSectionX, cameraSectionY, cameraSectionZ, performance.now())
    this.cullUniforms.occlusionMinY.value = this.occlusion.minY
    if (this.uploadedOcclusion === this.occlusion.version) return
    this.uploadedOcclusion = this.occlusion.version
    this.occlusionMasks.needsUpdate = true
  }

  /** Once per frame, before it is drawn. */
  updateFade(...args: Parameters<SectionFadeGPU['sync']>): void {
    this.fading = this.fade.sync(...args)
    for (const pass of this.fadePasses) pass.mesh.visible = this.fading
  }

  /** Land beyond the render distance. Its buffers exist only while it is on. */
  setFarLand(on: boolean): FarLandGPU | undefined {
    if (on) this.farLand ??= new FarLandGPU(this.farLandShared)
    else {
      this.farLand?.dispose()
      this.farLand = undefined
    }
    return this.farLand
  }

  setFog(color: THREE.Color | null, near = 1, far = 1000): void {
    for (const u of [this.cubeUniforms, this.legacyUniforms, this.blendUniforms]) {
      u.fogEnabled.value = color ? 1 : 0
      if (!color) continue
      u.fogColor.value.copy(color)
      u.fogNear.value = near
      u.fogFar.value = far
    }
  }

  /**
   * Renders one frame into the canvas or the bound render target. Synchronous: three queues the GPU work, nothing here awaits it.
   * `beforeWorld` runs once the frame's geometry is queued for upload. `camera`: an eye of a headset, culled and sorted for on its own.
   */
  renderFrame(beforeWorld?: () => void, camera: THREE.PerspectiveCamera = this.camera): FrameStats {
    if (this.disposed || this.lost) return this.lastStats
    const t0 = performance.now()

    for (const pass of this.passes) pass.prepare()
    for (const pass of this.fadePasses) pass.prepare(false)

    // the camera sits in a container (yaw / pitch / roll) inside the scene: parents first
    camera.updateWorldMatrix(true, false)
    updateFrustumPlanes(this.frustumPlanes, camera, (camera as any).reversedDepth === true)
    this.cullUniforms.cameraOffset.value.setFromMatrixPosition(camera.matrixWorld)
    this.farLand?.prepare()
    this.gpuTimer.beginFrame()
    beforeWorld?.()
    // the hand pass after the world turns autoClear off; the world always starts from a cleared frame
    this.renderer.autoClear = true
    if (this.depthCullGate.isActive(this.depthCulling)) {
      this.drawInTwoSteps(camera)
    } else {
      for (const pass of this.passes) pass.cullAndFinalize(this.computeList)
      if (this.fading) for (const pass of this.fadePasses) pass.cullAndFinalize(this.computeList)
      this.farLand?.addCull(this.computeList, false)
      runCompute(this.renderer, this.computeList)
      this.gpuTimer.enter('world')
      this.renderer.render(this.scene, camera)
    }
    this.gpuTimer.enter('overlay')

    this.frame++
    if (this.frame % 30 === 0) void this.readStats()

    this.lastStats = {
      cpuFrameMs: performance.now() - t0,
      visibleFaces: this.visibleCounts[0]! + this.visibleCounts[1]!,
      visibleQuads: this.visibleCounts[2]!,
      visibleBlendQuads: this.visibleCounts[3]!,
      usedFaces: this.blocks.usedFaces + this.cutoutBlocks.usedFaces,
      capacityFaces: this.blocks.capacity + this.cutoutBlocks.capacity,
      usedQuads: this.legacy.usedQuads,
      usedBlendQuads: this.blend.usedQuads,
      sectionCount: this.blocks.sectionCount
    }
    return this.lastStats
  }

  /**
   * The opaque blocks that were in sight in the last frame, then everything else: by then their depth tells which of the other sections
   * are hidden (`DepthCull`). The camera of both is this frame's, so what comes into sight is never a frame late.
   */
  private drawInTwoSteps(camera: THREE.PerspectiveCamera): void {
    const { renderer, scene, cullUniforms, passes, blendPass } = this
    cullUniforms.toClip.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    for (const pass of passes) if (pass !== blendPass) pass.cullKnown(this.computeList)
    runCompute(renderer, this.computeList)
    this.gpuTimer.enter('world')

    // the sky planes ignore depth, they have to be under the blocks. Lights in both steps: other lights are other shaders for three
    const objects = this.sceneObjects
    objects.length = 0
    for (const object of scene.children) if (object.visible) objects.push(object)
    const isSky = (object: THREE.Object3D) => object.renderOrder === SKY_PLANE_RENDER_ORDER
    const isBlocks = (object: THREE.Object3D) => passes.some(pass => pass.mesh === object && pass !== blendPass)
    for (const object of objects) object.visible = isBlocks(object) || isSky(object) || (object as THREE.Light).isLight === true
    renderer.render(scene, camera)

    this.depthPyramid.build()
    for (const pass of passes) pass.cullRest(this.computeList)
    if (this.fading) for (const pass of this.fadePasses) pass.cullRest(this.computeList)
    this.farLand?.addCull(this.computeList, true)
    runCompute(renderer, this.computeList)

    for (const object of objects) object.visible = !isSky(object)
    const { background, matrixWorldAutoUpdate } = scene
    // a background colour clears the frame even without autoClear
    scene.background = null
    scene.matrixWorldAutoUpdate = false
    renderer.autoClear = false
    renderer.render(scene, camera)
    renderer.autoClear = true
    scene.background = background
    scene.matrixWorldAutoUpdate = matrixWorldAutoUpdate
    for (const object of objects) object.visible = true
  }

  /** After everything drawn this frame, the hand included. */
  endFrame(): void {
    this.gpuTimer.endFrame()
  }

  private async readStats(): Promise<void> {
    if (this.readingStats) return
    this.readingStats = true
    try {
      const counts = await Promise.all(this.passes.map(async pass => pass.readCounts()))
      for (const [i, { visible }] of counts.entries()) this.visibleCounts[i] = visible
      const [cubes, cutout, quads] = counts
      // of a hidden full block section about half the faces would have been drawn: at most three directions can face the camera
      const hidden = (cubes!.hidden + cutout!.hidden) / 2 + quads!.hidden
      const { x, y } = this.renderer.getDrawingBufferSize(this.bufferSize)
      this.depthCullGate.update(cubes!.visible + cutout!.visible + quads!.visible, hidden, x * y, performance.now())
    } catch {
      // device lost or renderer disposed mid-read; stats stay stale
    } finally {
      this.readingStats = false
    }
  }

  private get streams() {
    return [this.blocks, this.cutoutBlocks, this.legacy, this.blend]
  }

  /** GPU bytes held by the world streams. */
  get gpuBytes(): number {
    return this.streams.reduce((sum, stream) => sum + stream.gpuBytes, this.farLand?.gpuBytes ?? 0)
  }

  /** Drops all world geometry (world switch, reconnect). */
  clearWorld(): void {
    for (const pass of this.passes) pass.stream.clear()
    this.occlusion.clear()
    this.fade.reset()
  }

  get stats(): FrameStats {
    return this.lastStats
  }

  /**
   * Calls back when the graphics device goes away on its own. Not with three's `onDeviceLost`: it leaves out the reason "destroyed", and
   * Safari gives that one after a crash of its graphics process too.
   */
  onLost(callback: (reason: string) => void): void {
    const { device } = this.renderer.backend as unknown as { device: GPUDevice }
    void device.lost.then(info => {
      if (this.disposed) return
      this.lost = true
      callback(info.message || info.reason || 'unknown reason')
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.sunShadows.dispose()
    this.setFarLand(false)
    for (const pass of [...this.fadePasses, ...this.passes]) pass.dispose()
    for (const stream of this.streams) stream.dispose()
    this.fade.dispose(this.renderer)
    this.depthPyramid.dispose()
    this.effects.dispose()
    this.renderer.dispose()
  }
}
