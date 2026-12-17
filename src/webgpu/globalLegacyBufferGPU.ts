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
 * Vertex data is packed into two vec4 streams plus a vec2:
 *   posSky   = (x, y, z, skyLight)     position relative to the section centre (-8..8)
 *   colBlock = (r, g, b, blockLight)
 *   uvs      = (u, v)
 * vec4 rather than vec3: three.js pads 3-component storage attributes into a new array on first
 * upload and drops our reference to the original, so later edits would never reach the GPU.
 */

import * as THREE from 'three/webgpu'
import { SECTION_META_STRIDE } from './globalBlockBufferGPU'
import { DirtyRanges } from './dirtyRanges'

export const VERTS_PER_QUAD = 4
export const DRAW_VERTS_PER_QUAD = 6

/** Bytes per vertex across all attribute buffers (posSky 16 + colBlock 16 + uv 8). */
export const BYTES_PER_VERTEX = 40

/** Bit position of the section-metadata index inside `quadMeta.y`. */
export const SECTION_INDEX_SHIFT = 12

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
}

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
}

export class GlobalLegacyBufferGPU {
  posSky!: THREE.StorageBufferAttribute
  colBlock!: THREE.StorageBufferAttribute
  uvs!: THREE.StorageBufferAttribute
  /**
   * Per quad: (vertexBase, packed). `packed` holds the corner permutation in bits 0..7 (see
   * `quadCornerPermutation`) and the owning section's metadata index in bits 12..31.
   */
  quadMeta!: THREE.StorageBufferAttribute
  /** Same layout as the cube path's sectionMeta, so cullCompute can consume it. */
  readonly sectionMeta: THREE.StorageBufferAttribute
  /** Compacted visible quad indices written by the cull pass. */
  visibleQuads!: THREE.StorageBufferAttribute

  /** Bumped whenever the storage attributes are replaced (growth): bindings must be rebuilt. */
  generation = 0

  private capacityQuads: number
  private readonly maxCapacityQuads: number
  private readonly maxSections: number

  private posSkyCpu!: Float32Array
  private colBlockCpu!: Float32Array
  private uvsCpu!: Float32Array
  private quadMetaCpu!: Uint32Array
  private readonly meta: Int32Array

  private readonly sectionSlots = new Map<string, Slot>()
  private freeList: Array<{ quadStart: number; quadCount: number }> = []
  private freeMetaIndices: number[] = []
  private metaHighWatermark = 0
  private quadHighWatermark = 0
  private readonly dirtyQuads = new DirtyRanges(1024)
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

  constructor(opts: GlobalLegacyBufferGPUOptions = {}) {
    this.capacityQuads = opts.initialCapacityQuads ?? INITIAL_CAPACITY_QUADS
    this.maxCapacityQuads = opts.maxCapacityQuads ?? Number.POSITIVE_INFINITY
    this.maxSections = opts.maxSections ?? 32_768
    this.meta = new Int32Array(this.maxSections * SECTION_META_STRIDE)
    this.sectionMeta = new THREE.StorageBufferAttribute(this.meta, SECTION_META_STRIDE)
    this.allocateStorage(this.capacityQuads)
  }

  private allocateStorage(quads: number, copyFrom?: GlobalLegacyBufferGPU): void {
    const verts = quads * VERTS_PER_QUAD
    const posSky = new Float32Array(verts * 4)
    const colBlock = new Float32Array(verts * 4)
    const uvs = new Float32Array(verts * 2)
    const quadMeta = new Uint32Array(quads * 2)
    if (copyFrom) {
      posSky.set(this.posSkyCpu)
      colBlock.set(this.colBlockCpu)
      uvs.set(this.uvsCpu)
      quadMeta.set(this.quadMetaCpu)
    }
    this.posSkyCpu = posSky
    this.colBlockCpu = colBlock
    this.uvsCpu = uvs
    this.quadMetaCpu = quadMeta
    this.posSky = new THREE.StorageBufferAttribute(posSky, 4)
    this.colBlock = new THREE.StorageBufferAttribute(colBlock, 4)
    this.uvs = new THREE.StorageBufferAttribute(uvs, 2)
    this.quadMeta = new THREE.StorageBufferAttribute(quadMeta, 2)
    this.visibleQuads = new THREE.StorageBufferAttribute(new Uint32Array(quads), 1)
    this.generation++
  }

  /** Corner permutation (see `quadCornerPermutation`) plus the section index above it. */
  private static packQuad(indices: Uint32Array | Uint16Array, indexBase: number, localVertBase: number, sectionMetaIndex: number): number {
    return (quadCornerPermutation(indices, indexBase, localVertBase) | ((sectionMetaIndex & 0xf_ff_ff) << SECTION_INDEX_SHIFT)) >>> 0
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
    const vertBase = slot.quadStart * VERTS_PER_QUAD
    const vertCount = quadCount * VERTS_PER_QUAD
    const posSky = this.posSkyCpu
    const colBlock = this.colBlockCpu
    const { positions, colors, skyLights, blockLights } = geo
    for (let v = 0; v < vertCount; v++) {
      const d = (vertBase + v) * 4
      const s = v * 3
      posSky[d] = positions[s]!
      posSky[d + 1] = positions[s + 1]!
      posSky[d + 2] = positions[s + 2]!
      posSky[d + 3] = skyLights[v] ?? 1
      colBlock[d] = colors[s] ?? 1
      colBlock[d + 1] = colors[s + 1] ?? 1
      colBlock[d + 2] = colors[s + 2] ?? 1
      colBlock[d + 3] = blockLights[v] ?? 0
    }
    this.uvsCpu.set(geo.uvs.subarray(0, vertCount * 2), vertBase * 2)

    for (let q = 0; q < quadCount; q++) {
      const localVertBase = q * VERTS_PER_QUAD
      const o = (slot.quadStart + q) * 2
      this.quadMetaCpu[o] = vertBase + localVertBase
      this.quadMetaCpu[o + 1] = GlobalLegacyBufferGPU.packQuad(geo.indices, q * DRAW_VERTS_PER_QUAD, localVertBase, slot.metaIndex)
    }
    this.dirtyQuads.add(slot.quadStart, slot.quadStart + quadCount)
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

  /** Geometric growth (x1.5), clamped to the device ceiling: few replacements, each costs a full upload and a rebind. */
  private grow(needed: number): boolean {
    const target = this.quadHighWatermark + needed
    if (target > this.maxCapacityQuads) return false
    const next = Math.min(this.maxCapacityQuads, Math.max(target, Math.ceil(this.capacityQuads * 1.5), this.capacityQuads + MIN_GROWTH_QUADS))
    this.allocateStorage(next, this)
    this.capacityQuads = next
    // new GPU buffers: everything in use has to be uploaded again
    this.dirtyQuads.clear()
    this.dirtyQuads.add(0, this.quadHighWatermark)
    return true
  }

  /** Queues uploads of every changed quad and section record (all of them; see the cube buffer). */
  flushUploads(): boolean {
    this.dirtyMeta.flush([[this.sectionMeta, SECTION_META_STRIDE]])
    return this.dirtyQuads.flush([
      [this.posSky, VERTS_PER_QUAD * 4],
      [this.colBlock, VERTS_PER_QUAD * 4],
      [this.uvs, VERTS_PER_QUAD * 2],
      [this.quadMeta, 2]
    ])
  }

  hasSection(sectionKey: string): boolean {
    return this.sectionSlots.has(sectionKey)
  }

  get fragmentation(): number {
    if (this.quadHighWatermark === 0) return 0
    return this.freeList.reduce((sum, b) => sum + b.quadCount, 0) / this.quadHighWatermark
  }

  /** CPU-side bytes, surfaced to the memory harness. */
  get cpuBytes(): number {
    return this.posSkyCpu.byteLength + this.colBlockCpu.byteLength + this.uvsCpu.byteLength + this.quadMetaCpu.byteLength + this.meta.byteLength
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
    this.dirtyQuads.clear()
  }

  dispose(): void {
    this.clear()
  }
}
