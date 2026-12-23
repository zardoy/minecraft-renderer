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
  CULL_WORKGROUP_SIZE,
  FINALIZE_THREADS,
  type CullUniforms
} from './cullCompute'

export interface WorldStream {
  readonly sectionMeta: THREE.StorageBufferAttribute
  /** Changes whenever the stream's storage attributes are replaced. */
  readonly generation: number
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
}

/** Storage attributes of a stream (its own plus the visible list), released when replaced. */
type BoundAttributes = Set<THREE.BufferAttribute>

export class WorldPass<S extends WorldStream> {
  readonly mesh: THREE.Mesh
  readonly args = createDrawArgs()
  visible: THREE.StorageBufferAttribute | undefined

  private cull: THREE.ComputeNode | undefined
  private finalize: THREE.ComputeNode | undefined
  private builtGeneration = -1
  private bound: BoundAttributes = new Set()

  constructor(
    readonly name: string,
    readonly stream: S,
    private readonly shared: WorldPassShared,
    private readonly createMaterial: (stream: S, visible: THREE.StorageBufferAttribute) => THREE.NodeMaterial,
    /** The stream's own storage attributes, for release after growth. */
    private readonly streamAttributes: (stream: S) => THREE.BufferAttribute[],
    renderOrder = 0
  ) {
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
    const previousMaterial = this.mesh.material as THREE.Material | THREE.Material[] | undefined
    const previousCull = this.cull
    const previousFinalize = this.finalize
    const previousBound = this.bound

    this.mesh.material = this.createMaterial(this.stream, visible)
    const resources = {
      sectionMeta: this.stream.sectionMeta,
      visible,
      args: this.args,
      frustumPlanes: this.shared.frustumPlanes,
      occlusion: this.shared.occlusion
    }
    this.cull = createSectionCull(resources, this.shared.cullUniforms)
    this.finalize = createCullFinalize(resources)
    this.visible = visible
    this.builtGeneration = this.stream.generation
    this.bound = new Set([visible, ...this.streamAttributes(this.stream)])

    if (previousMaterial && !Array.isArray(previousMaterial)) previousMaterial.dispose()
    previousCull?.dispose()
    previousFinalize?.dispose()
    // GPU buffers of replaced attributes; WebGPU defers the free until in-flight work is done
    const attributes = (this.shared.renderer as any)._attributes
    for (const attribute of previousBound) {
      if (!this.bound.has(attribute)) attributes?.delete(attribute)
    }
  }

  /** Before the frame: queue uploads, rebind after growth. */
  prepare(): boolean {
    const pending = this.stream.flushUploads()
    if (this.stream.generation !== this.builtGeneration) this.rebuild()
    return pending
  }

  /** Cull every section slot into the visible list, then derive the draw args. */
  cullAndFinalize(): void {
    const { renderer } = this.shared
    renderer.compute(this.cull!, Math.max(1, this.stream.sectionDispatchCount) * CULL_WORKGROUP_SIZE)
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
    this.cull?.dispose()
    this.finalize?.dispose()
    const attributes = (this.shared.renderer as any)._attributes
    for (const attribute of this.bound) attributes?.delete(attribute)
    attributes?.delete(this.args)
  }
}
