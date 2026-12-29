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
  ARG_HIDDEN,
  ARG_LAST_VISIBLE,
  createDrawArgs,
  createVisibleList,
  createSectionCull,
  createCullFinalize,
  createBucketStarts,
  createDistanceBuckets,
  createSeenSections,
  type CullResources,
  type CullUniforms,
  type DepthCull,
  type FadeCull
} from './cullCompute'
import type { DepthPyramid } from './depthPyramid'
import type { GpuStorageHost } from './gpuStorage'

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
  /** Queues this frame's uploads. */
  flushUploads(): void
  /** Frees what growing replaced; called once a pass has bound the new attributes. The others follow before they draw again. */
  releaseReplaced(): void
  clear(): void
}

export type WorldPassShared = {
  renderer: THREE.WebGPURenderer
  storage: GpuStorageHost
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

export type WorldPassOptions = {
  renderOrder?: number
  /** Draw the sections far to near (see-through faces). */
  sorted?: boolean
  /** Can leave out sections behind nearer blocks, see `cullKnown` / `cullRest`. */
  depthCull?: Pick<DepthCull, 'pyramid' | 'margin'>
  /** Without the sections that are still fading in, or only those. */
  fade?: FadeCull
  /** A second look at the same faces, drawn after all passes of the kind (undefined: none at the moment). */
  overlay?: (stream: any, visible: THREE.StorageBufferAttribute) => THREE.NodeMaterial | undefined
  overlayOrder?: number
}

/** The compute nodes of one cull: one dispatch over all sections, two for a sorted pass with `bucketStarts` between them. */
type CullStep = { culls: THREE.ComputeNode[]; finalize: THREE.ComputeNode }

export const setWorkgroups = (node: THREE.ComputeNode, count: number): void => {
  const size = (node as any).dispatchSize as number[] | null
  if (size) size[0] = count
  else (node as any).dispatchSize = [count, 1, 1]
}

/**
 * Runs compute steps in order, as one submission: every submission has a fixed price, and on its own each of these small steps would
 * be one. `list` has to be the same array every time, three keeps its state by it.
 */
export function runCompute(renderer: THREE.WebGPURenderer, list: THREE.ComputeNode[]): void {
  if (list.length > 0) renderer.compute(list)
  list.length = 0
}

export class WorldPass<S extends WorldStream> {
  readonly mesh: THREE.Mesh
  private readonly overlay: THREE.Mesh | undefined
  readonly args = createDrawArgs()
  visible: THREE.StorageBufferAttribute | undefined

  /** Everything in one step. */
  private whole: CullStep | undefined
  /** With the depth test: what was in sight last frame, then the rest (`DepthCull`). A sorted pass is drawn once, in the second step. */
  private known: CullStep | undefined
  private rest: CullStep | undefined
  private readonly seen: THREE.StorageBufferAttribute | undefined
  private readonly buckets: THREE.StorageBufferAttribute | undefined
  private readonly bucketStarts: THREE.ComputeNode | undefined
  private builtGeneration = -1
  private builtEffects = -1
  private overlayMaterial: THREE.NodeMaterial | undefined

  constructor(
    readonly name: string,
    readonly stream: S,
    private readonly shared: WorldPassShared,
    private readonly createMaterial: (stream: S, visible: THREE.StorageBufferAttribute) => THREE.NodeMaterial,
    private readonly options: WorldPassOptions = {},
    /** The pass of the same stream that draws what this one leaves out (`FadeCull`); prepared before this one, its visible list serves both. */
    private readonly other?: WorldPass<S>
  ) {
    if (options.depthCull && !options.sorted) this.seen = createSeenSections(stream.sectionMeta.count)
    if (options.sorted) {
      this.buckets = createDistanceBuckets()
      this.bucketStarts = createBucketStarts(this.buckets)
      setWorkgroups(this.bucketStarts, 1)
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
    this.mesh.renderOrder = options.renderOrder ?? 0
    shared.scene.add(this.mesh)
    if (options.overlay) {
      this.overlay = new THREE.Mesh(geometry)
      this.overlay.name = `${name}Overlay`
      this.overlay.frustumCulled = false
      this.overlay.matrixAutoUpdate = false
      this.overlay.renderOrder = options.overlayOrder ?? this.mesh.renderOrder
      this.overlay.visible = false
      shared.scene.add(this.overlay)
    }
    this.rebuild()
  }

  private rebuild(): void {
    const previousVisible = this.visible
    const visible = this.other?.visible ?? createVisibleList(this.shared.storage, this.stream.capacity, this.options.fade ? 2 : 1)
    const previousSteps = [this.whole, this.known, this.rest]

    this.visible = visible
    this.rebuildMaterial(visible)
    const resources = {
      sectionMeta: this.stream.sectionMeta,
      visible,
      args: this.args,
      frustumPlanes: this.shared.frustumPlanes,
      occlusion: this.shared.occlusion
    }
    this.whole = this.createStep(resources)
    if (this.options.depthCull) {
      const depth = { ...this.options.depthCull, seen: this.seen }
      if (this.seen) this.known = this.createStep(resources, { ...depth, phase: 'known' })
      this.rest = this.createStep(resources, { ...depth, phase: this.seen ? 'rest' : 'all' })
    }
    this.builtGeneration = this.stream.generation

    for (const step of previousSteps) this.disposeStep(step)
    // WebGPU defers the free until in-flight work is done
    if (previousVisible && !this.other) this.shared.storage.release(previousVisible)
    this.stream.releaseReplaced()
  }

  private createStep(resources: CullResources, depth?: DepthCull): CullStep {
    const { buckets } = this
    const { fade } = this.options
    const { cullUniforms } = this.shared
    const finalize = createCullFinalize(resources, { secondStep: depth?.phase === 'rest', fromEnd: fade?.only })
    setWorkgroups(finalize, 1)
    return {
      culls: buckets
        ? (['count', 'write'] as const).map(phase => createSectionCull(resources, cullUniforms, { sorted: { buckets, phase }, depth, fade }))
        : [createSectionCull(resources, cullUniforms, { depth, fade })],
      finalize
    }
  }

  private disposeStep(step: CullStep | undefined): void {
    if (!step) return
    for (const cull of step.culls) cull.dispose()
    step.finalize.dispose()
  }

  private rebuildMaterial(visible: THREE.StorageBufferAttribute): void {
    const previous = this.mesh.material as THREE.Material | THREE.Material[] | undefined
    this.builtEffects = this.shared.effects.version
    this.mesh.material = this.createMaterial(this.stream, visible)
    if (previous && !Array.isArray(previous)) previous.dispose()
    if (!this.overlay) return
    this.overlayMaterial?.dispose()
    this.overlayMaterial = this.options.overlay!(this.stream, visible)
    if (this.overlayMaterial) this.overlay.material = this.overlayMaterial
    this.setVisible(this.mesh.visible)
  }

  setVisible(visible: boolean): void {
    this.mesh.visible = visible
    if (this.overlay) this.overlay.visible = visible && !!this.overlayMaterial
  }

  /** Before the frame: queue uploads (unless another pass of the same stream did), rebind after growth, follow switched effects. */
  prepare(upload = true): void {
    if (upload) this.stream.flushUploads()
    if (this.stream.generation !== this.builtGeneration) this.rebuild()
    else if (this.shared.effects.version !== this.builtEffects) this.rebuildMaterial(this.visible!)
  }

  /** Adds the steps that cull every section slot into the visible list and derive the draw args; `runCompute` runs them. */
  cullAndFinalize(list: THREE.ComputeNode[]): void {
    this.addStep(list, this.whole)
  }

  /** First of two draws of a frame: the sections that were in sight in the last one. Not for a sorted pass. */
  cullKnown(list: THREE.ComputeNode[]): void {
    this.addStep(list, this.known)
  }

  /** Once the depth pyramid has what the first draw left: the sections in sight that are not drawn yet. */
  cullRest(list: THREE.ComputeNode[]): void {
    this.addStep(list, this.rest)
  }

  private addStep(list: THREE.ComputeNode[], step: CullStep | undefined): void {
    if (!step) return
    for (const [i, cull] of step.culls.entries()) {
      if (i > 0) list.push(this.bucketStarts!)
      setWorkgroups(cull, Math.max(1, this.stream.sectionDispatchCount))
      list.push(cull)
    }
    list.push(step.finalize)
  }

  /** Items drawn in the last finished frame and items of the sections its depth test left out (async GPU readback). */
  async readCounts(): Promise<{ visible: number; hidden: number }> {
    const args = new Uint32Array(await this.shared.renderer.getArrayBufferAsync(this.args))
    return { visible: args[ARG_LAST_VISIBLE] ?? 0, hidden: args[ARG_HIDDEN] ?? 0 }
  }

  dispose(): void {
    this.shared.scene.remove(this.mesh)
    if (this.overlay) this.shared.scene.remove(this.overlay)
    this.overlayMaterial?.dispose()
    this.mesh.geometry.dispose()
    ;(this.mesh.material as THREE.Material).dispose()
    for (const step of [this.whole, this.known, this.rest]) this.disposeStep(step)
    this.bucketStarts?.dispose()
    // the stream's own buffers stay: other passes draw it too
    if (this.visible && !this.other) this.shared.storage.release(this.visible)
    const attributes = (this.shared.renderer as any)._attributes
    attributes?.delete(this.args)
    if (this.buckets) attributes?.delete(this.buckets)
    if (this.seen) attributes?.delete(this.seen)
  }
}
