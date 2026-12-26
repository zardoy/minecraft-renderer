/**
 * One GPU-driven geometry stream (shader cubes, quads, or blended quads) end to end: the section
 * buffer, its visible list, the cull + finalize compute nodes, the indirect draw args and the
 * mesh that draws it.
 *
 * Everything bound to the stream's storage attributes is built once per stream generation. The
 * stream replaces its attributes only when it grows, so pipelines compile then and not when the
 * number of sections changes.
 */

import * as THREE from 'three/webgpu'

import {
  createDrawArgs,
  createVisibleList,
  createSectionCull,
  createCullFinalize,
  createBucketStarts,
  createDistanceBuckets,
  CULL_WORKGROUP_SIZE,
  FINALIZE_THREADS,
  type CullUniforms
} from './cullCompute'

export interface WorldStream {
  readonly sectionMeta: THREE.StorageBufferAttribute
  /** Changes whenever the stream's storage attributes are replaced. */
  readonly generation: number
  /** Changes with every change of the geometry. */
  readonly changes: number
  /** Items (faces or quads) the storage can hold; sizes the visible list. */
  readonly capacity: number
  /** Section slots the cull must cover. */
  readonly sectionDispatchCount: number
  /** Queues this frame's uploads; true when some remain for later frames. */
  flushUploads(): boolean
  clear(): void
}

export type WorldPassShared = {
  renderer: THREE.WebGPURenderer
  scene: THREE.Scene
  /** Shared [0,1,2, 2,1,3] index buffer of one draw chunk. */
  chunkIndex: THREE.BufferAttribute
  frustumPlanes: THREE.StorageBufferAttribute
  /** `OcclusionGrid.hidden`, shared by all passes. */
  occlusion: THREE.StorageBufferAttribute
  cullUniforms: CullUniforms
  /** The materials are built again when its `version` changes. */
  effects: { readonly version: number }
}

/** Storage attributes of a stream (its own plus the visible list), released when replaced. */
type BoundAttributes = Set<THREE.BufferAttribute>

export class WorldPass<S extends WorldStream> {
  readonly mesh: THREE.Mesh
  readonly args = createDrawArgs()
  visible: THREE.StorageBufferAttribute | undefined

  /** One dispatch over all sections; two for a sorted pass, with `bucketStarts` between them. */
  private culls: THREE.ComputeNode[] = []
  private readonly buckets: THREE.StorageBufferAttribute | undefined
  private readonly bucketStarts: THREE.ComputeNode | undefined
  private finalize: THREE.ComputeNode | undefined
  private builtGeneration = -1
  private builtEffects = -1
  private bound: BoundAttributes = new Set()

  constructor(
    readonly name: string,
    readonly stream: S,
    private readonly shared: WorldPassShared,
    private readonly createMaterial: (stream: S, visible: THREE.StorageBufferAttribute) => THREE.NodeMaterial,
    /** The stream's own storage attributes, for release after growth. */
    private readonly streamAttributes: (stream: S) => THREE.BufferAttribute[],
    renderOrder = 0,
    /** Draw the sections far to near (see-through faces). */
    sorted = false
  ) {
    if (sorted) {
      this.buckets = createDistanceBuckets()
      this.bucketStarts = createBucketStarts(this.buckets)
    }
    const geometry = new THREE.BufferGeometry()
    // never read by the shaders; three still expects a position attribute on a mesh geometry
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(4 * 3), 3))
    geometry.setIndex(shared.chunkIndex)
    geometry.setIndirect(this.args)
    this.mesh = new THREE.Mesh(geometry)
    this.mesh.name = name
    this.mesh.frustumCulled = false
    this.mesh.matrixAutoUpdate = false
    this.mesh.renderOrder = renderOrder
    shared.scene.add(this.mesh)
    this.rebuild()
  }

  private rebuild(): void {
    const visible = createVisibleList(this.stream.capacity)
    const previousCulls = this.culls
    const previousFinalize = this.finalize
    const previousBound = this.bound

    this.visible = visible
    this.rebuildMaterial(visible)
    const resources = {
      sectionMeta: this.stream.sectionMeta,
      visible,
      args: this.args,
      frustumPlanes: this.shared.frustumPlanes,
      occlusion: this.shared.occlusion
    }
    const { buckets } = this
    this.culls = buckets
      ? (['count', 'write'] as const).map(phase => createSectionCull(resources, this.shared.cullUniforms, { buckets, phase }))
      : [createSectionCull(resources, this.shared.cullUniforms)]
    this.finalize = createCullFinalize(resources)
    this.builtGeneration = this.stream.generation
    this.bound = new Set([visible, ...this.streamAttributes(this.stream)])

    for (const cull of previousCulls) cull.dispose()
    previousFinalize?.dispose()
    // GPU buffers of replaced attributes; WebGPU defers the free until in-flight work is done
    const attributes = (this.shared.renderer as any)._attributes
    for (const attribute of previousBound) {
      if (!this.bound.has(attribute)) attributes?.delete(attribute)
    }
  }

  private rebuildMaterial(visible: THREE.StorageBufferAttribute): void {
    const previous = this.mesh.material as THREE.Material | THREE.Material[] | undefined
    this.builtEffects = this.shared.effects.version
    this.mesh.material = this.createMaterial(this.stream, visible)
    if (previous && !Array.isArray(previous)) previous.dispose()
  }

  /** Before the frame: queue uploads (unless another pass of the same stream did), rebind after growth, follow switched effects. */
  prepare(upload = true): boolean {
    const pending = upload && this.stream.flushUploads()
    if (this.stream.generation !== this.builtGeneration) this.rebuild()
    else if (this.shared.effects.version !== this.builtEffects) this.rebuildMaterial(this.visible!)
    return pending
  }

  /** Cull every section slot into the visible list, then derive the draw args. */
  cullAndFinalize(): void {
    const { renderer } = this.shared
    const threads = Math.max(1, this.stream.sectionDispatchCount) * CULL_WORKGROUP_SIZE
    for (const [i, cull] of this.culls.entries()) {
      if (i > 0) renderer.compute(this.bucketStarts!, 1)
      renderer.compute(cull, threads)
    }
    renderer.compute(this.finalize!, FINALIZE_THREADS)
  }

  /** Visible items of the last finished frame (async GPU readback; for stats only). */
  async readVisibleCount(): Promise<number> {
    const buffer = await this.shared.renderer.getArrayBufferAsync(this.args)
    return new Uint32Array(buffer)[6] ?? 0
  }

  dispose(): void {
    this.shared.scene.remove(this.mesh)
    this.mesh.geometry.dispose()
    ;(this.mesh.material as THREE.Material).dispose()
    for (const cull of this.culls) cull.dispose()
    this.bucketStarts?.dispose()
    this.finalize?.dispose()
    const attributes = (this.shared.renderer as any)._attributes
    for (const attribute of this.bound) attributes?.delete(attribute)
    attributes?.delete(this.args)
    if (this.buckets) attributes?.delete(this.buckets)
  }
}
