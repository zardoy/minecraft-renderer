/**
 * GPU-resident buffer of shader-cube faces (full blocks) for the WebGPU backend.
 *
 * Per-sectionKey add/remove over one storage buffer, like `three/globalBlockBuffer.ts`, with two
 * differences that matter at high render distance:
 *
 *  1. **Interleaved storage.** Faces stay `uvec4` exactly as the mesher emits them, so adding a
 *     section is one counting sort + memcpy, not a per-face de-interleave into planar arrays.
 *  2. **Section records are GPU-visible.** Each section slot publishes
 *     (sx, sy, sz, faceStart, faceCount, faces per direction) so the cull compute pass tests
 *     sections and compacts visible faces on the GPU. The CPU never walks sections per frame.
 *
 * Only changed ranges are uploaded. The storage attributes are replaced when the buffer grows;
 * `generation` changes then, and whoever binds them (materials, cull passes) must rebuild.
 */

import * as THREE from 'three/webgpu'
import { WORD0 } from '../three/shaders/cubeBlockShader'
import { DirtyRanges } from './dirtyRanges'

export const WORDS_PER_FACE = 4
export const BYTES_PER_FACE = WORDS_PER_FACE * 4

const DEFAULT_INITIAL_CAPACITY_FACES = 512_000
const MIN_GROWTH_FACES = 512_000

/**
 * Fields per section record (int32):
 *   0..2   sx, sy, sz (section indices: world block coordinate / 16)
 *   3      faceStart
 *   4      faceCount
 *   5..10  faces per direction (UP, DOWN, EAST, WEST, SOUTH, NORTH); all 0 = one undivided run
 *   11..15 spare
 */
export const SECTION_META_STRIDE = 16
export const RUN_COUNTS_OFFSET = 5
export const FACE_DIRECTIONS = 6

type Slot = { start: number; count: number; metaIndex: number }

export type SortedFaces = {
  /** Faces reordered: all UP faces first, then DOWN, EAST, WEST, SOUTH, NORTH. */
  words: Uint32Array
  /** Face count per direction, indexed by faceId. */
  runCounts: Int32Array
}

/**
 * Counting-sorts a section's faces by direction (faceId, word0 bits 12..14).
 *
 * With each direction contiguous, the cull pass keeps or drops whole runs per section (at most
 * three directions can face the camera) without reading a single face word. Stable.
 */
export function sortFacesByDirection(words: Uint32Array, faceCount: number, out?: Uint32Array): SortedFaces {
  const runCounts = new Int32Array(FACE_DIRECTIONS)
  for (let f = 0; f < faceCount; f++) {
    const faceId = (words[f * WORDS_PER_FACE]! >>> WORD0.FACE_SHIFT) & 0x7
    runCounts[faceId < FACE_DIRECTIONS ? faceId : 0]!++
  }

  const cursor = new Int32Array(FACE_DIRECTIONS)
  let running = 0
  for (let d = 0; d < FACE_DIRECTIONS; d++) {
    cursor[d] = running
    running += runCounts[d]!
  }

  const sorted = out && out.length >= faceCount * WORDS_PER_FACE ? out : new Uint32Array(faceCount * WORDS_PER_FACE)
  for (let f = 0; f < faceCount; f++) {
    const src = f * WORDS_PER_FACE
    const faceId = (words[src]! >>> WORD0.FACE_SHIFT) & 0x7
    const dst = cursor[faceId < FACE_DIRECTIONS ? faceId : 0]!++ * WORDS_PER_FACE
    sorted[dst] = words[src]!
    sorted[dst + 1] = words[src + 1]!
    sorted[dst + 2] = words[src + 2]!
    sorted[dst + 3] = words[src + 3]!
  }

  return { words: sorted, runCounts }
}

export type GlobalBlockBufferGPUOptions = {
  initialCapacityFaces?: number
  maxSections?: number
  /** Clamp derived from device limits; see `maxFacesForLimits`. */
  maxCapacityFaces?: number
}

export class GlobalBlockBufferGPU {
  /** Interleaved uvec4 face words, bound read-only in the cube shader. */
  faceWords!: THREE.StorageBufferAttribute
  readonly sectionMeta: THREE.StorageBufferAttribute

  /** Bumped whenever `faceWords` is replaced (growth): bindings must be rebuilt. */
  generation = 0
  /** Bumped whenever geometry changes (the sun shadow map has to be drawn again). */
  changes = 0

  private capacityFaces = 0
  private readonly maxCapacityFaces: number
  private readonly maxSections: number

  private words!: Uint32Array
  private readonly meta: Int32Array

  private readonly sectionSlots = new Map<string, Slot>()
  private freeList: Array<{ start: number; count: number }> = []
  private freeMetaIndices: number[] = []
  private metaHighWatermark = 0
  private highWatermark = 0

  private readonly dirtyFaces = new DirtyRanges(4096)
  private readonly dirtyMeta = new DirtyRanges(64)
  /** Reused destination for the direction sort, so uploads don't allocate per section. */
  private sortScratch: Uint32Array = new Uint32Array(0)

  constructor(opts: GlobalBlockBufferGPUOptions = {}) {
    this.maxCapacityFaces = opts.maxCapacityFaces ?? Number.POSITIVE_INFINITY
    this.maxSections = opts.maxSections ?? 32_768
    this.meta = new Int32Array(this.maxSections * SECTION_META_STRIDE)
    this.sectionMeta = new THREE.StorageBufferAttribute(this.meta, SECTION_META_STRIDE)
    this.allocateStorage(Math.min(opts.initialCapacityFaces ?? DEFAULT_INITIAL_CAPACITY_FACES, this.maxCapacityFaces))
  }

  /** Section slots the cull pass has to dispatch over. */
  get sectionDispatchCount(): number {
    return this.metaHighWatermark
  }

  get usedFaces(): number {
    return this.highWatermark
  }

  get capacity(): number {
    return this.capacityFaces
  }

  get sectionCount(): number {
    return this.sectionSlots.size
  }

  private allocateStorage(faces: number): void {
    const words = new Uint32Array(faces * WORDS_PER_FACE)
    if (this.words) words.set(this.words.subarray(0, Math.min(this.words.length, words.length)))
    this.words = words
    this.capacityFaces = faces
    this.faceWords = new THREE.StorageBufferAttribute(words, WORDS_PER_FACE)
    this.generation++
  }

  /**
   * Inserts or replaces a section's faces.
   *
   * @param words interleaved uvec4 words from the mesher (length >= faceCount * 4)
   * @param sx section index (world x / 16), likewise sy, sz
   * @returns false when the faces do not fit (device limit reached)
   */
  addSection(sectionKey: string, words: Uint32Array, faceCount: number, sx: number, sy: number, sz: number): boolean {
    if (faceCount === 0) {
      this.removeSection(sectionKey)
      return true
    }
    const { words: sorted, runCounts } = sortFacesByDirection(words, faceCount, this.sortScratch)
    if (sorted.length > this.sortScratch.length) this.sortScratch = sorted
    const faceWords = sorted.subarray(0, faceCount * WORDS_PER_FACE)

    const existing = this.sectionSlots.get(sectionKey)
    if (existing?.count === faceCount) {
      this.words.set(faceWords, existing.start * WORDS_PER_FACE)
      this.dirtyFaces.add(existing.start, existing.start + faceCount)
      this.writeMeta(existing.metaIndex, sx, sy, sz, existing.start, faceCount, runCounts)
      return true
    }
    if (existing) this.removeSection(sectionKey)

    const start = this.allocate(faceCount)
    if (start === undefined) return false

    const metaIndex = this.freeMetaIndices.pop() ?? this.metaHighWatermark++
    if (metaIndex >= this.maxSections) {
      this.metaHighWatermark = Math.min(this.metaHighWatermark, this.maxSections)
      this.release(start, faceCount)
      return false
    }

    this.words.set(faceWords, start * WORDS_PER_FACE)
    this.dirtyFaces.add(start, start + faceCount)
    this.sectionSlots.set(sectionKey, { start, count: faceCount, metaIndex })
    this.writeMeta(metaIndex, sx, sy, sz, start, faceCount, runCounts)
    return true
  }

  removeSection(sectionKey: string): void {
    const slot = this.sectionSlots.get(sectionKey)
    if (!slot) return
    this.sectionSlots.delete(sectionKey)
    // faceCount 0: the cull pass skips the slot, so its faces are never emitted again
    this.writeMeta(slot.metaIndex, 0, 0, 0, 0, 0)
    this.freeMetaIndices.push(slot.metaIndex)
    this.release(slot.start, slot.count)
  }

  private writeMeta(metaIndex: number, sx: number, sy: number, sz: number, faceStart: number, faceCount: number, runCounts?: Int32Array): void {
    const o = metaIndex * SECTION_META_STRIDE
    this.meta[o] = sx
    this.meta[o + 1] = sy
    this.meta[o + 2] = sz
    this.meta[o + 3] = faceStart
    this.meta[o + 4] = faceCount
    for (let d = 0; d < FACE_DIRECTIONS; d++) this.meta[o + RUN_COUNTS_OFFSET + d] = runCounts?.[d] ?? 0
    this.dirtyMeta.add(metaIndex, metaIndex + 1)
    this.changes++
  }

  private allocate(count: number): number | undefined {
    // exact fit first, else the first block that is large enough
    let best = -1
    for (let i = 0; i < this.freeList.length; i++) {
      const block = this.freeList[i]!
      if (block.count === count) {
        best = i
        break
      }
      if (block.count > count && best === -1) best = i
    }
    if (best !== -1) {
      const block = this.freeList[best]!
      const { start } = block
      if (block.count === count) this.freeList.splice(best, 1)
      else {
        block.start += count
        block.count -= count
      }
      return start
    }

    if (this.highWatermark + count > this.capacityFaces && !this.grow(count)) return undefined
    const start = this.highWatermark
    this.highWatermark += count
    return start
  }

  private release(start: number, count: number): void {
    if (start + count !== this.highWatermark) {
      this.freeList.push({ start, count })
      return
    }
    // trailing block: give it back to the watermark, then any free blocks now trailing too
    this.highWatermark = start
    let changed = true
    while (changed) {
      changed = false
      for (let i = 0; i < this.freeList.length; i++) {
        const b = this.freeList[i]!
        if (b.start + b.count === this.highWatermark) {
          this.highWatermark = b.start
          this.freeList.splice(i, 1)
          changed = true
          break
        }
      }
    }
  }

  /** Geometric growth (x1.5): few replacements, each costs a full upload and a rebind. */
  private grow(needed: number): boolean {
    const target = this.highWatermark + needed
    if (target > this.maxCapacityFaces) return false
    const next = Math.min(this.maxCapacityFaces, Math.max(target, Math.ceil(this.capacityFaces * 1.5), this.capacityFaces + MIN_GROWTH_FACES))
    this.allocateStorage(next)
    this.dirtyFaces.clear()
    this.dirtyFaces.add(0, this.highWatermark)
    return true
  }

  get fragmentation(): number {
    if (this.highWatermark === 0) return 0
    return this.freeList.reduce((sum, b) => sum + b.count, 0) / this.highWatermark
  }

  /**
   * Queues uploads of every changed face and section record. All of them, every frame: a section
   * record must never go live before its faces, or the slot's previous contents get drawn.
   */
  flushUploads(): boolean {
    this.dirtyMeta.flush([[this.sectionMeta, SECTION_META_STRIDE]])
    return this.dirtyFaces.flush([[this.faceWords, WORDS_PER_FACE]])
  }

  hasSection(sectionKey: string): boolean {
    return this.sectionSlots.has(sectionKey)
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
    this.highWatermark = 0
    this.metaHighWatermark = 0
    this.dirtyFaces.clear()
  }

  dispose(): void {
    this.clear()
  }

  /** Bytes of CPU-side backing store, surfaced to the memory harness. */
  get cpuBytes(): number {
    return this.words.byteLength + this.meta.byteLength
  }
}
