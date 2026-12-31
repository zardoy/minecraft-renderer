/** The far land's buffers, its cull steps and its two indirect draws. Exists only while far land is on. */

import * as THREE from 'three/webgpu'

import type { BlockEffectsGPU } from '../blockEffectsGPU'
import { createCullFinalize, createDrawArgs, createVisibleList, type CullUniforms } from '../cullCompute'
import type { DepthPyramid } from '../depthPyramid'
import { GpuStorage } from '../gpuStorage'
import type { CubeBlockUniforms } from '../shaders/cubeBlockNode'
import { setWorkgroups, type WorldPassShared } from '../worldPass'
import { WORDS_PER_CELL } from './farLandCells'
import { createFarLandCull, createFarLandMaterial, createFarLandUniforms, type FarLandUniforms } from './farLandNode'
import { FarLandTiles, MAX_FAR_TILES, MAX_NEAR_TILES, TILE_CELLS, TILE_RECORD, TOTAL_CELLS, TOTAL_CROWNS } from './farLandTiles'
import { tilesInSight, type LandView } from './tilesInSight'

/** After all opaque blocks (they hide much of it), before the sections that are fading in over it. */
const RENDER_ORDER = 3
/** The top and one side per axis. A cell with a crown can have six, but never all tiles are in sight, and all of them forest. */
const FACES_PER_CELL = 3
/** Grain farther away is too small to see. */
const MAX_GRAIN = 256
/** Planes that nothing is behind. */
const EVERYWHERE = new Float32Array(6 * 4)

export type FarLandShared = Pick<WorldPassShared, 'renderer' | 'storage' | 'scene' | 'chunkIndex' | 'frustumPlanes'> & {
  cullUniforms: CullUniforms
  blockUniforms: CubeBlockUniforms
  effects: BlockEffectsGPU
  pyramid: DepthPyramid
}

type LandCells = { cells: GpuStorage; crowns: GpuStorage }

/** The tiles with cells of one block, or all others: each has its own shader, and so its own visible list. */
class FarLandPass {
  /** Of the tiles in sight this frame. */
  private readonly records: THREE.StorageBufferAttribute
  private seenCount = 0
  private readonly visible: THREE.StorageBufferAttribute
  private readonly args = createDrawArgs()
  private readonly mesh: THREE.Mesh
  private readonly cull: THREE.ComputeNode
  /** Also leaves out what is behind the blocks drawn before (the second step of a frame with depth culling). */
  private readonly depthCull: THREE.ComputeNode
  private readonly finalize: THREE.ComputeNode
  private builtEffects = -1

  constructor(
    private readonly shared: FarLandShared,
    private readonly uniforms: FarLandUniforms,
    private readonly land: LandCells,
    private readonly isNear: boolean
  ) {
    const { storage, scene, cullUniforms, blockUniforms, pyramid } = shared
    const maxTiles = isNear ? MAX_NEAR_TILES : MAX_FAR_TILES
    this.records = new THREE.StorageBufferAttribute(new Int32Array(maxTiles * TILE_RECORD), 4)
    this.visible = createVisibleList(storage, maxTiles * TILE_CELLS * FACES_PER_CELL)

    const geometry = new THREE.BufferGeometry()
    // never read, see `WorldPass`
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(4 * 3), 3))
    geometry.setIndex(shared.chunkIndex)
    geometry.setIndirect(this.args)
    this.mesh = new THREE.Mesh(geometry)
    this.mesh.name = isNear ? 'nearFarLandGPU' : 'farLandGPU'
    this.mesh.frustumCulled = false
    this.mesh.matrixAutoUpdate = false
    this.mesh.renderOrder = RENDER_ORDER
    this.updateMaterial()
    scene.add(this.mesh)

    const buffers = { ...this.resources, args: this.args }
    this.cull = createFarLandCull(buffers, uniforms, cullUniforms, blockUniforms)
    this.depthCull = createFarLandCull(buffers, uniforms, cullUniforms, blockUniforms, pyramid)
    this.finalize = createCullFinalize(buffers)
    setWorkgroups(this.finalize, 1)
  }

  private get resources() {
    return { cells: this.land.cells.attribute, crowns: this.land.crowns.attribute, tiles: this.records, visible: this.visible }
  }

  private updateMaterial(): void {
    const { effects, blockUniforms } = this.shared
    if (this.builtEffects === effects.version) return
    if (this.builtEffects !== -1) (this.mesh.material as THREE.Material).dispose()
    this.builtEffects = effects.version
    this.mesh.material = createFarLandMaterial(this.resources, this.uniforms, blockUniforms, effects, this.isNear)
  }

  prepare(tiles: FarLandTiles, view: LandView): void {
    this.updateMaterial()
    const { records } = this
    this.seenCount = tilesInSight(tiles.records, tiles.count, records.array as Int32Array, view, this.isNear)
    this.mesh.visible = this.seenCount > 0
    if (this.seenCount === 0) return
    records.clearUpdateRanges()
    records.addUpdateRange(0, this.seenCount * TILE_RECORD)
    records.needsUpdate = true
  }

  addCull(list: THREE.ComputeNode[], behindBlocks: boolean): void {
    if (this.seenCount === 0) return
    const cull = behindBlocks ? this.depthCull : this.cull
    setWorkgroups(cull, this.seenCount)
    list.push(cull, this.finalize)
  }

  get gpuBytes(): number {
    return (this.visible.count + this.records.array.length) * 4
  }

  dispose(): void {
    const { scene, storage, renderer } = this.shared
    scene.remove(this.mesh)
    // the index belongs to all world passes: disposing the geometry would free it
    this.mesh.geometry.setIndex(null)
    this.mesh.geometry.dispose()
    ;(this.mesh.material as THREE.Material).dispose()
    for (const step of [this.cull, this.depthCull, this.finalize]) step.dispose()
    storage.release(this.visible)
    const attributes = (renderer as any)._attributes
    attributes?.delete(this.args)
    attributes?.delete(this.records)
  }
}

export class FarLandGPU {
  readonly tiles: FarLandTiles
  readonly uniforms = createFarLandUniforms()
  private readonly land: LandCells
  /** Near ones first: they hide some of the others. */
  private readonly passes: FarLandPass[]

  constructor(private readonly shared: FarLandShared) {
    const { storage } = shared
    const cells = new GpuStorage(storage, TOTAL_CELLS, WORDS_PER_CELL, WORDS_PER_CELL)
    const crowns = new GpuStorage(storage, TOTAL_CROWNS, WORDS_PER_CELL, WORDS_PER_CELL)
    this.land = { cells, crowns }
    this.tiles = new FarLandTiles(cells, crowns)
    this.passes = [true, false].map(isNear => new FarLandPass(shared, this.uniforms, this.land, isNear))
  }

  /** Before a frame (or an eye of it), once it is known where the camera is and what it sees. */
  prepare(): void {
    const { tiles, uniforms } = this
    const { cullUniforms, blockUniforms, frustumPlanes } = this.shared
    const { x, y, z } = cullUniforms.cameraOriginFrac.value
    const delta = cullUniforms.originDelta.value
    uniforms.detailUntil.value = Math.min(tiles.fineUntil, MAX_GRAIN)
    const view: LandView = {
      planes: cullUniforms.frustumCullEnabled.value > 0.5 ? frustumPlanes.array : EVERYWHERE,
      section: cullUniforms.sectionOriginRel.value,
      inSection: { x: x - delta.x, y: y - delta.y, z: z - delta.z },
      worldMinY: uniforms.worldMinY.value,
      fogFar: blockUniforms.fogEnabled.value > 0.5 ? blockUniforms.fogFar.value : Infinity
    }
    for (const pass of this.passes) pass.prepare(tiles, view)
  }

  /** Adds the steps that find the faces in sight; `runCompute` runs them. */
  addCull(list: THREE.ComputeNode[], behindBlocks: boolean): void {
    for (const pass of this.passes) pass.addCull(list, behindBlocks)
  }

  get gpuBytes(): number {
    const { cells, crowns } = this.land
    return this.passes.reduce((sum, pass) => sum + pass.gpuBytes, cells.byteLength + crowns.byteLength + this.tiles.records.byteLength)
  }

  dispose(): void {
    for (const pass of this.passes) pass.dispose()
    this.land.cells.dispose()
    this.land.crowns.dispose()
  }
}
