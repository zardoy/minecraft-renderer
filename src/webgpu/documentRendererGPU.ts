/**
 * WebGPU frame for the world geometry.
 *
 * Per frame, for each stream (cubes, quads, blended quads):
 *   1. queue the changed ranges of the section buffers for upload
 *   2. cull compute: frustum + face-direction test per section, compacted visible list
 *   3. finalize compute: draw args from the visible count
 * then one render: one indexed indirect draw per stream.
 *
 * Per-frame CPU work does not depend on how many sections are loaded: the CPU uploads what
 * changed, a few uniforms and the frustum planes, and issues the same handful of commands.
 */

import * as THREE from 'three/webgpu'

import { GlobalBlockBufferGPU } from './globalBlockBufferGPU'
import { GlobalLegacyBufferGPU } from './globalLegacyBufferGPU'
import { createChunkIndex, createCullUniforms, updateFrustumPlanes } from './cullCompute'
import { createCubeBlockNodeMaterial, createCubeBlockUniforms } from './shaders/cubeBlockNode'
import { createLegacyBlockNodeMaterial, createLegacyBlockUniforms } from './shaders/legacyBlockNode'
import { detectWebGpuSupport, maxFacesForLimits, type WebGpuSupport } from './capabilities'
import { WorldPass } from './worldPass'
import { GpuTimer } from './gpuTimer'
import { OcclusionGrid } from '../lib/occlusionGrid'

export type DocumentRendererGPUOptions = {
  canvas: HTMLCanvasElement | OffscreenCanvas
  atlas: THREE.Texture
  tintPalette: THREE.Texture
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
  uploadsPending: boolean
}

const BYTES_PER_QUAD_GPU = 4 * 40

export class DocumentRendererGPU {
  readonly scene = new THREE.Scene()
  readonly camera = new THREE.PerspectiveCamera(75, 1, 0.05, 4096)
  readonly blocks: GlobalBlockBufferGPU
  readonly legacy: GlobalLegacyBufferGPU
  readonly blend: GlobalLegacyBufferGPU

  readonly cullUniforms = createCullUniforms()
  readonly cubeUniforms = createCubeBlockUniforms()
  readonly legacyUniforms = createLegacyBlockUniforms()
  readonly blendUniforms = createLegacyBlockUniforms()

  /** Which sections the camera can see into (Smart Cull); fed by the world renderer, read by the cull passes. */
  readonly occlusion = new OcclusionGrid()
  private readonly occlusionMasks = new THREE.StorageBufferAttribute(this.occlusion.hidden, 1)
  private uploadedOcclusion = 0

  private readonly frustumPlanes = new THREE.StorageBufferAttribute(new Float32Array(6 * 4), 4)
  private readonly cubePass: WorldPass<GlobalBlockBufferGPU>
  private readonly legacyPass: WorldPass<GlobalLegacyBufferGPU>
  private readonly blendPass: WorldPass<GlobalLegacyBufferGPU>
  private readonly passes: Array<WorldPass<any>>

  /** GPU time per pass, measured only while something reads it (F3). */
  readonly gpuTimer: GpuTimer

  private disposed = false
  private frame = 0
  private readonly visibleCounts = [0, 0, 0]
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
    sectionCount: 0,
    uploadsPending: false
  }

  private constructor(
    readonly renderer: THREE.WebGPURenderer,
    readonly support: Extract<WebGpuSupport, { supported: true }>,
    opts: DocumentRendererGPUOptions
  ) {
    this.gpuTimer = new GpuTimer(renderer)
    const { limits } = support
    this.blocks = new GlobalBlockBufferGPU({ initialCapacityFaces: opts.initialCapacityFaces, maxCapacityFaces: maxFacesForLimits(limits) })
    const maxQuads = Math.floor(Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize) / 16 / 4)
    this.legacy = new GlobalLegacyBufferGPU({ maxCapacityQuads: maxQuads })
    this.blend = new GlobalLegacyBufferGPU({ initialCapacityQuads: 32_000, maxCapacityQuads: maxQuads })

    const shared = {
      renderer,
      scene: this.scene,
      chunkIndex: createChunkIndex(),
      frustumPlanes: this.frustumPlanes,
      occlusion: this.occlusionMasks,
      cullUniforms: this.cullUniforms
    }
    const quadAttributes = (s: GlobalLegacyBufferGPU) => [s.posSky, s.colBlock, s.uvs, s.quadMeta]

    this.cubePass = new WorldPass(
      'worldCubesGPU',
      this.blocks,
      shared,
      (stream, visible) =>
        createCubeBlockNodeMaterial({ faceWords: stream.faceWords, visibleFaces: visible, atlas: opts.atlas, tintPalette: opts.tintPalette }, this.cubeUniforms)
          .material,
      stream => [stream.faceWords]
    )
    this.legacyPass = new WorldPass(
      'worldQuadsGPU',
      this.legacy,
      shared,
      (stream, visible) => createLegacyBlockNodeMaterial(stream, visible, opts.atlas, this.legacyUniforms),
      quadAttributes,
      1
    )
    // blended last, over the depth both opaque passes wrote
    this.blendPass = new WorldPass(
      'worldBlendGPU',
      this.blend,
      shared,
      (stream, visible) => createLegacyBlockNodeMaterial(stream, visible, opts.atlas, this.blendUniforms, { transparent: true }),
      quadAttributes,
      10
    )
    this.passes = [this.cubePass, this.legacyPass, this.blendPass]
  }

  static async create(opts: DocumentRendererGPUOptions): Promise<DocumentRendererGPU> {
    const support = await detectWebGpuSupport()
    if (!support.supported) throw new Error(`WebGPU unavailable: ${support.reason}`)

    const renderer = new THREE.WebGPURenderer({
      canvas: opts.canvas as HTMLCanvasElement,
      antialias: opts.antialias ?? false,
      // far terrain at high render distance: depth precision where the default would z-fight
      reversedDepthBuffer: true,
      // the defaults (128 MiB bindings) are far below what a large world needs
      requiredLimits: {
        maxStorageBufferBindingSize: support.limits.maxStorageBufferBindingSize,
        maxBufferSize: support.limits.maxBufferSize,
        maxStorageBuffersPerShaderStage: support.limits.maxStorageBuffersPerShaderStage
      }
    } as any)
    await renderer.init()
    // shaders output display values already (same as the WebGL path)
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace

    return new DocumentRendererGPU(renderer, support, opts)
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

  setDebugMode(mode: number): void {
    this.cubeUniforms.debugMode.value = mode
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

  setFog(color: THREE.Color | null, near = 1, far = 1000): void {
    for (const u of [this.cubeUniforms, this.legacyUniforms, this.blendUniforms]) {
      u.fogEnabled.value = color ? 1 : 0
      if (!color) continue
      u.fogColor.value.copy(color)
      u.fogNear.value = near
      u.fogFar.value = far
    }
  }

  /** Renders one frame. Synchronous: three queues the GPU work, nothing here awaits it. */
  renderFrame(): FrameStats {
    if (this.disposed) return this.lastStats
    const t0 = performance.now()

    let uploadsPending = false
    for (const pass of this.passes) uploadsPending = pass.prepare() || uploadsPending

    // the camera sits in a container (yaw / pitch / roll) inside the scene: parents first
    this.camera.updateWorldMatrix(true, false)
    updateFrustumPlanes(this.frustumPlanes, this.camera, (this.camera as any).reversedDepth === true)
    this.gpuTimer.beginFrame()
    for (const pass of this.passes) pass.cullAndFinalize()
    // the hand pass after the world turns autoClear off; the world always starts from a cleared frame
    this.renderer.autoClear = true
    this.renderer.render(this.scene, this.camera)

    this.frame++
    if (this.frame % 30 === 0) void this.readStats()

    this.lastStats = {
      cpuFrameMs: performance.now() - t0,
      visibleFaces: this.visibleCounts[0]!,
      visibleQuads: this.visibleCounts[1]!,
      visibleBlendQuads: this.visibleCounts[2]!,
      usedFaces: this.blocks.usedFaces,
      capacityFaces: this.blocks.capacity,
      usedQuads: this.legacy.usedQuads,
      usedBlendQuads: this.blend.usedQuads,
      sectionCount: this.blocks.sectionCount,
      uploadsPending
    }
    return this.lastStats
  }

  /** After everything drawn this frame, the hand included. */
  endFrame(): void {
    this.gpuTimer.endFrame()
  }

  private async readStats(): Promise<void> {
    if (this.readingStats) return
    this.readingStats = true
    try {
      const counts = await Promise.all(this.passes.map(async pass => pass.readVisibleCount()))
      for (const [i, count] of counts.entries()) this.visibleCounts[i] = count
    } catch {
      // device lost or renderer disposed mid-read; stats stay stale
    } finally {
      this.readingStats = false
    }
  }

  /** Estimated GPU bytes held by the world streams. */
  get gpuBytes(): number {
    return this.blocks.cpuBytes + (this.legacy.capacity + this.blend.capacity) * BYTES_PER_QUAD_GPU
  }

  /** Drops all world geometry (world switch, reconnect). */
  clearWorld(): void {
    for (const pass of this.passes) pass.stream.clear()
    this.occlusion.clear()
  }

  get stats(): FrameStats {
    return this.lastStats
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const pass of this.passes) pass.dispose()
    this.renderer.dispose()
  }
}
