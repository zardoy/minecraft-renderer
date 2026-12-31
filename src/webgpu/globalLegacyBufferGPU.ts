/**
 * GPU-resident buffer for **non-full-block** geometry: stairs, slabs, fences, torches, plants and
 * every other model the mesher emits as indexed quads (and, in a second instance, the blended
 * geometry: water, glass, ice).
 *
 * The geometry is quad-based: the mesher stores 4 verts + 6 indices per quad, where the indices
 * are a per-quad corner template (values 0..3 relative to the quad's vertex base). So it has the
 * same shape as the cube path and is drawn the same way (see `worldPass.ts`): quads pulled from
 * storage through the cull pass's visible list, one indexed indirect draw per buffer.
 *
 * A quad is 4 vertices of 16 bytes (see `quadVertexFormat.ts`), stored at 4 x its index, plus one word:
 * 68 bytes. Like the faces of the cube path they only exist on the GPU.
 */

import * as THREE from 'three/webgpu'
import { SECTION_META_STRIDE } from './globalBlockBufferGPU'
import { DirtyRanges } from './dirtyRanges'
import { GpuStorage, type GpuStorageHost } from './gpuStorage'
import { VERTEX_WORDS, packVertices, packWaterCorner } from './quadVertexFormat'
import { decodeFoliageSwayLevel } from '../mesher-shared/foliageSway'

export const VERTS_PER_QUAD = 4
export const DRAW_VERTS_PER_QUAD = 6

const WORDS_PER_QUAD = VERTS_PER_QUAD * VERTEX_WORDS
/** 4 vertices and the quad's own word. */
export const BYTES_PER_QUAD = WORDS_PER_QUAD * 4 + 4

/** Bit position of the sway levels inside a quad's word: 2 bits for each of the 4 stored corners (see `mesher-shared/foliageSway.ts`). */
export const SWAY_LEVEL_SHIFT = 8
/** In the place of the sway levels, for the corners of water. */
export const WATER_CORNER = {
  /** Moves with the waves: at the surface, but not where more water comes from above. */
  moves: 1,
  /** Of the surface seen from above: moves, and has a depth instead of texture coordinates (`packWaterCorner`). */
  surface: 2,
  /** The same where water comes from above. */
  stillSurface: 3
} as const
/** Bit position of the section-metadata index inside a quad's word. */
export const SECTION_INDEX_SHIFT = 16
export const SECTION_INDEX_MASK = 0xff_ff

const INITIAL_CAPACITY_QUADS = 128_000
const MIN_GROWTH_QUADS = 128_000

/** Source geometry, identical to `LegacySectionGeometry` in the WebGL implementation. */
export type LegacySectionGeometry = {
  positions: Float32Array
  colors: Float32Array
  skyLights: Float32Array
  blockLights: Float32Array
  uvs: Float32Array
  indices: Uint32Array | Uint16Array
  /** See `MesherGeometryOutput`. */
  waterDepths?: Uint8Array
}

/** Place and size of a texture in the atlas, 0..1. */
export type AtlasTile = { u: number; v: number; su: number; sv: number }

type Slot = { quadStart: number; quadCount: number; metaIndex: number }

/**
 * Every quad is drawn with the shared index pattern [0,1,2, 2,1,3] (two triangles sharing the
 * slot-1/slot-2 edge). The mesher's own template is any two triangles over the quad's 4 corners;
 * this finds the corner for each pattern slot so the drawn triangles are the mesher's ones (same
 * diagonal, same winding). Returns 4 corners x 2 bits.
 */
export function quadCornerPermutation(indices: ArrayLike<number>, indexBase: number, localVertBase: number): number {
  const t0 = [indices[indexBase]! - localVertBase, indices[indexBase + 1]! - localVertBase, indices[indexBase + 2]! - localVertBase]
  const t1 = [indices[indexBase + 3]! - localVertBase, indices[indexBase + 4]! - localVertBase, indices[indexBase + 5]! - localVertBase]
  // rotate t0 so its corner that t1 lacks comes first: (p0, p1, p2), shared edge p1-p2
  const lone = t0.findIndex(c => !t1.includes(c))
  if (lone === -1) return IDENTITY_PERMUTATION
  const p0 = t0[lone]!
  const p1 = t0[(lone + 1) % 3]!
  const p2 = t0[(lone + 2) % 3]!
  const p3 = t1.find(c => c !== p1 && c !== p2)
  if (p3 === undefined || [p0, p1, p2, p3].some(c => c < 0 || c > 3)) return IDENTITY_PERMUTATION
  return (p0 | (p1 << 2) | (p2 << 4) | (p3 << 6)) >>> 0
}

const IDENTITY_PERMUTATION = 0 | (1 << 2) | (2 << 4) | (3 << 6)

export type GlobalLegacyBufferGPUOptions = {
  initialCapacityQuads?: number
  maxSections?: number
  maxCapacityQuads?: number
  /** Size of the atlas in pixels, for a stream with plants: the mesher marks what sways in the atlas coordinates. */
  swayAtlas?: { width: number; height: number }
  /** The texture of water, for the stream that has it. */
  waterTile?: AtlasTile
}

export class GlobalLegacyBufferGPU {
  /** Same layout as the cube path's sectionMeta, so cullCompute can consume it. */
  readonly sectionMeta: THREE.StorageBufferAttribute
  /** Bumped whenever the storage attributes are replaced (growth): bindings must be rebuilt. */
  generation = 0
  /** Bumped whenever geometry changes (the sun shadow map has to be drawn again). */
  changes = 0

  private capacityQuads: number
  private readonly maxCapacityQuads: number
  private readonly maxSections: number
  private readonly swayAtlas: { width: number; height: number } | undefined
  readonly waterTile: AtlasTile | undefined

  private readonly vertexStorage: GpuStorage
  private readonly quadStorage: GpuStorage
  /** The section being added, reused so that adding allocates nothing. */
  private vertexScratch = new Uint32Array(0)
  private quadScratch = new Uint32Array(0)
  private readonly meta: Int32Array

  private readonly sectionSlots = new Map<string, Slot>()
  private freeList: Array<{ quadStart: number; quadCount: number }> = []
  private freeMetaIndices: number[] = []
  private metaHighWatermark = 0
  private quadHighWatermark = 0
  private readonly dirtyMeta = new DirtyRanges(64)

  get sectionDispatchCount(): number {
    return this.metaHighWatermark
  }

  get usedQuads(): number {
    return this.quadHighWatermark
  }

  get capacity(): number {
    return this.capacityQuads
  }

  get sectionCount(): number {
    return this.sectionSlots.size
  }

  /** uvec4 per vertex, see `quadVertexFormat.ts`. */
  get vertices(): THREE.StorageBufferAttribute {
    return this.vertexStorage.attribute
  }

  /** Per quad: corner permutation in bits 0..7 (see `quadCornerPermutation`), sway levels or water marks in 8..15, the section's metadata index in 16..31. */
  get quadMeta(): THREE.StorageBufferAttribute {
    return this.quadStorage.attribute
  }

  constructor(host: GpuStorageHost, opts: GlobalLegacyBufferGPUOptions = {}) {
    this.capacityQuads = opts.initialCapacityQuads ?? INITIAL_CAPACITY_QUADS
    this.maxCapacityQuads = opts.maxCapacityQuads ?? Number.POSITIVE_INFINITY
    this.maxSections = Math.min(opts.maxSections ?? 32_768, SECTION_INDEX_MASK + 1)
    this.swayAtlas = opts.swayAtlas
    this.waterTile = opts.waterTile
    this.meta = new Int32Array(this.maxSections * SECTION_META_STRIDE)
    this.sectionMeta = new THREE.StorageBufferAttribute(this.meta, SECTION_META_STRIDE)
    this.vertexStorage = new GpuStorage(host, this.capacityQuads, WORDS_PER_QUAD, VERTEX_WORDS)
    this.quadStorage = new GpuStorage(host, this.capacityQuads, 1, 1)
  }

  /** Sway levels of a quad's 4 corners. Read here because the packed 16 bit coordinates cannot hold the mesher's tiny marks. */
  private swayLevels(uvs: Float32Array, vertex: number): number {
    if (!this.swayAtlas) return 0
    const { width, height } = this.swayAtlas
    let levels = 0
    for (let c = 0; c < VERTS_PER_QUAD; c++) {
      levels |= decodeFoliageSwayLevel(uvs[(vertex + c) * 2]!, uvs[(vertex + c) * 2 + 1]!, width, height) << (c * 2)
    }
    return levels
  }

  /** Marks of a quad's 4 corners (`WATER_CORNER`), and the depth into the packed corners. */
  private waterCorners({ waterDepths, positions, uvs }: LegacySectionGeometry, vertex: number): number {
    const tile = this.waterTile
    if (!tile || !waterDepths || vertex >= waterDepths.length) return 0
    let marks = 0
    for (let corner = vertex; corner < vertex + VERTS_PER_QUAD; corner++) {
      const height = positions[corner * 3 + 1]! - Math.floor(positions[corner * 3 + 1]!)
      // the ends of a block are 0.0001 inside of it
      const moves = height > 0.01 && height < 0.99
      const depth = waterDepths[corner]!
      if (depth > 0) {
        const [farU, farV] = [uvs[corner * 2]! > tile.u + tile.su / 2, uvs[corner * 2 + 1]! > tile.v + tile.sv / 2]
        this.vertexScratch[corner * VERTEX_WORDS + 3] = packWaterCorner(depth, farU, farV)
      }
      const mark = depth === 0 ? (moves ? WATER_CORNER.moves : 0) : moves ? WATER_CORNER.surface : WATER_CORNER.stillSurface
      marks |= mark << ((corner - vertex) * 2)
    }
    return marks
  }

  addSection(sectionKey: string, geo: LegacySectionGeometry, sx: number, sy: number, sz: number): boolean {
    const vertCount = geo.positions.length / 3
    const quadCount = geo.indices.length / DRAW_VERTS_PER_QUAD

    if (!Number.isInteger(quadCount) || vertCount !== quadCount * VERTS_PER_QUAD) {
      return false
    }

    const existing = this.sectionSlots.get(sectionKey)
    if (existing) {
      if (existing.quadCount === quadCount) {
        this.writeGeometry(existing, geo, quadCount)
        this.writeMeta(existing.metaIndex, sx, sy, sz, existing.quadStart, quadCount)
        return true
      }
      this.removeSection(sectionKey)
    }

    if (quadCount === 0) return true

    const alloc = this.allocate(quadCount)
    if (!alloc) return false

    const metaIndex = this.freeMetaIndices.pop() ?? this.metaHighWatermark++
    if (metaIndex >= this.maxSections) {
      this.release(alloc.quadStart, quadCount)
      return false
    }

    const slot: Slot = { quadStart: alloc.quadStart, quadCount, metaIndex }
    this.writeGeometry(slot, geo, quadCount)
    this.sectionSlots.set(sectionKey, slot)
    this.writeMeta(metaIndex, sx, sy, sz, slot.quadStart, quadCount)
    return true
  }

  private writeGeometry(slot: Slot, geo: LegacySectionGeometry, quadCount: number): void {
    if (this.quadScratch.length < quadCount) {
      this.vertexScratch = new Uint32Array(quadCount * WORDS_PER_QUAD)
      this.quadScratch = new Uint32Array(quadCount)
    }
    packVertices(geo, quadCount * VERTS_PER_QUAD, this.vertexScratch, 0)
    for (let q = 0; q < quadCount; q++) {
      const vertex = q * VERTS_PER_QUAD
      this.quadScratch[q] =
        (quadCornerPermutation(geo.indices, q * DRAW_VERTS_PER_QUAD, vertex) |
          ((this.swayLevels(geo.uvs, vertex) | this.waterCorners(geo, vertex)) << SWAY_LEVEL_SHIFT) |
          (slot.metaIndex << SECTION_INDEX_SHIFT)) >>>
        0
    }
    this.vertexStorage.write(slot.quadStart, this.vertexScratch, quadCount)
    this.quadStorage.write(slot.quadStart, this.quadScratch, quadCount)
  }

  removeSection(sectionKey: string): void {
    const slot = this.sectionSlots.get(sectionKey)
    if (!slot) return
    this.sectionSlots.delete(sectionKey)

    // faceCount 0: the cull pass skips the slot, so its quads are never drawn again
    this.writeMeta(slot.metaIndex, 0, 0, 0, 0, 0)
    this.freeMetaIndices.push(slot.metaIndex)
    this.release(slot.quadStart, slot.quadCount)
  }

  private writeMeta(metaIndex: number, sx: number, sy: number, sz: number, quadStart: number, quadCount: number): void {
    const o = metaIndex * SECTION_META_STRIDE
    this.meta[o] = sx
    this.meta[o + 1] = sy
    this.meta[o + 2] = sz
    this.meta[o + 3] = quadStart
    this.meta[o + 4] = quadCount
    this.dirtyMeta.add(metaIndex, metaIndex + 1)
    this.changes++
  }

  private allocate(count: number): { quadStart: number } | null {
    let bestIndex = -1
    for (const [i, block] of this.freeList.entries()) {
      if (block.quadCount === count) {
        bestIndex = i
        break
      }
      if (block.quadCount > count && bestIndex === -1) bestIndex = i
    }

    if (bestIndex !== -1) {
      const block = this.freeList[bestIndex]!
      const quadStart = block.quadStart
      if (block.quadCount === count) this.freeList.splice(bestIndex, 1)
      else {
        block.quadStart += count
        block.quadCount -= count
      }
      return { quadStart }
    }

    if (this.quadHighWatermark + count > this.capacityQuads && !this.grow(count)) return null

    const quadStart = this.quadHighWatermark
    this.quadHighWatermark += count
    return { quadStart }
  }

  private release(quadStart: number, quadCount: number): void {
    this.freeList.push({ quadStart, quadCount })
    if (quadStart + quadCount === this.quadHighWatermark) {
      this.freeList.pop()
      this.quadHighWatermark = quadStart
      let changed = true
      while (changed) {
        changed = false
        for (const [i, b] of this.freeList.entries()) {
          if (b.quadStart + b.quadCount === this.quadHighWatermark) {
            this.quadHighWatermark = b.quadStart
            this.freeList.splice(i, 1)
            changed = true
            break
          }
        }
      }
    }
  }

  /** Geometric growth (x1.5), clamped to the device ceiling: few replacements, each costs a copy on the GPU and a rebind. */
  private grow(needed: number): boolean {
    const target = this.quadHighWatermark + needed
    if (target > this.maxCapacityQuads) return false
    const next = Math.min(this.maxCapacityQuads, Math.max(target, Math.ceil(this.capacityQuads * 1.5), this.capacityQuads + MIN_GROWTH_QUADS))
    for (const storage of [this.vertexStorage, this.quadStorage]) storage.grow(next, this.quadHighWatermark)
    this.capacityQuads = next
    this.generation++
    return true
  }

  /** Queues uploads of the changed section records (see the cube buffer). */
  flushUploads(): void {
    this.dirtyMeta.flush([[this.sectionMeta, SECTION_META_STRIDE]])
  }

  releaseReplaced(): void {
    this.vertexStorage.releaseReplaced()
    this.quadStorage.releaseReplaced()
  }

  hasSection(sectionKey: string): boolean {
    return this.sectionSlots.has(sectionKey)
  }

  get fragmentation(): number {
    if (this.quadHighWatermark === 0) return 0
    return this.freeList.reduce((sum, b) => sum + b.quadCount, 0) / this.quadHighWatermark
  }

  get gpuBytes(): number {
    return this.vertexStorage.byteLength + this.quadStorage.byteLength + this.meta.byteLength
  }

  /** Drops every section (world switch, reconnect). Storage is kept for reuse. */
  clear(): void {
    if (this.metaHighWatermark > 0) {
      this.meta.fill(0, 0, this.metaHighWatermark * SECTION_META_STRIDE)
      this.dirtyMeta.add(0, this.metaHighWatermark)
    }
    this.sectionSlots.clear()
    this.freeList = []
    this.freeMetaIndices = []
    this.quadHighWatermark = 0
    this.metaHighWatermark = 0
  }

  dispose(): void {
    this.clear()
    this.vertexStorage.dispose()
    this.quadStorage.dispose()
  }
}
