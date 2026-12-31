/**
 * Which far land there is and which of it is drawn.
 *
 * Land is kept and drawn in tiles of 16x16 cells: a tile covers 1, 2x2 or 4x4 chunks depending on its level. Every level has room for
 * 32x32 tiles around the camera, and a tile's place only depends on its coordinates (they wrap around), so moving only replaces the
 * tiles at the edge and the shader finds a neighbour without a table. The cells exist only on the GPU: what comes into range is asked
 * for again (`takeWanted`).
 *
 * The tiles to draw are picked here, whenever something changed (not per frame): a tile is split into four finer ones when it is near
 * and all of their data is there. So a missing finer level is never a hole, only coarser land. Chunks whose real geometry is on screen
 * are `covered` and left out.
 */

import { directionsOf, LAND_DIRECTIONS } from './landDirections'
import { ColumnLevels, CROWN_LEVELS, FAR_LAND_LEVELS, TOP_BIAS } from './farLandCells'

/** Tiles per side of the square that is kept of every level. */
export const RING_TILES = 32
export const TILES_PER_LEVEL = RING_TILES * RING_TILES
/** Cells of a tile. */
export const TILE_CELLS = 256
export const TOTAL_CELLS = FAR_LAND_LEVELS * TILES_PER_LEVEL * TILE_CELLS
export const TOTAL_CROWNS = CROWN_LEVELS * TILES_PER_LEVEL * TILE_CELLS

const COARSEST = FAR_LAND_LEVELS - 1
/** Chunks per side that are kept (of the coarsest level). */
const RING_CHUNKS = RING_TILES << COARSEST
/** The camera is within half a tile of the middle of the square. */
export const MAX_REACH = (RING_CHUNKS / 2 - (1 << COARSEST) / 2) * 16
/** The tiles are picked again when the camera is in another chunk; until then it moves up to this far. */
const CAMERA_SLACK = 24
/** Next to the player blocks of two and four would look like walls. */
const MIN_FINE_DISTANCE = 48

/**
 * How far away (blocks) cells of one block are still `cellPixels` wide, in whole chunks. Smaller ones cost as much as big ones (a phone's GPU
 * spends its time on the number of faces, not on their pixels) and only flicker. `height`: of the picture in visible pixels, `fov`: vertical, degrees.
 */
export const fineDistance = (height: number, fov: number, cellPixels: number): number => {
  const pixelsAtOneBlock = height / 2 / Math.tan((fov * Math.PI) / 360)
  return Math.max(Math.round(pixelsAtOneBlock / cellPixels / 16) * 16, MIN_FINE_DISTANCE)
}

/**
 * A tile to draw, 8 integers:
 *   0, 1  tile coordinates (chunk coordinates >> level)
 *   2     level
 *   3     highest top
 *   4     which of its chunks are drawn, one bit each (`x + (z << level)`)
 *   5     what is beyond its edges: 2 bits (`Beyond`) per direction (+x, -x, +z, -z) and chunk along the edge (up to 4)
 *   6     how far down its walls go at most, `-TOP_BIAS` = to the bottom of the world
 *   7     spare
 */
export const TILE_RECORD = 8

/** Next to nothing at all (void) a side only goes this far down: how thick such land is is not known. */
export const VOID_WALL = 16

/** What a wall at the edge of a chunk stands against. */
export const Beyond = {
  /** Nothing drawn here, or real blocks, which can have an opening at any height: the wall goes all the way down. */
  open: 0,
  same: 1,
  /** Finer cells: they can be lower than the coarse one that stands for them. */
  finer: 2
} as const

const TILES_IN_CIRCLE = Math.ceil(Math.PI * (RING_TILES / 2) ** 2)
/** Every tile that can be picked at once: the two finer levels lie in a circle, the coarsest one has its whole square. */
export const MAX_TILES = (FAR_LAND_LEVELS - 1) * TILES_IN_CIRCLE + TILES_PER_LEVEL
/** The same for those with cells of one block, and for the others. */
export const MAX_NEAR_TILES = TILES_IN_CIRCLE
export const MAX_FAR_TILES = MAX_TILES - MAX_NEAR_TILES

const PRESENT = 1
const ASKED = PRESENT << FAR_LAND_LEVELS
const COVERED = ASKED << FAR_LAND_LEVELS

const NONE = 0
const DRAWN = 1
const SPLIT = 2

export type CellWriter = {
  /** Writes `count` cells from the place `start` on. */
  write(start: number, words: Uint32Array, count: number): void
}

/** Chunk offsets from the camera's chunk, nearest first, and the directions each of them is in (the first one and how many). */
const spiral = (() => {
  let made: { offsets: Int8Array; directions: Uint8Array } | undefined
  return () => {
    if (made) return made
    const radius = RING_CHUNKS / 2
    const all: Array<[number, number]> = []
    for (let z = -radius; z < radius; z++) for (let x = -radius; x < radius; x++) if (x * x + z * z <= radius * radius) all.push([x, z])
    all.sort((a, b) => a[0] ** 2 + a[1] ** 2 - (b[0] ** 2 + b[1] ** 2))
    made = { offsets: Int8Array.from(all.flat()), directions: Uint8Array.from(all.flatMap(([x, z]) => directionsOf(x, z))) }
    return made
  }
})()

const chunkEntry = (cx: number, cz: number): number => (cz & (RING_CHUNKS - 1)) * RING_CHUNKS + (cx & (RING_CHUNKS - 1))
const tileSlot = (tx: number, tz: number): number => (tz & (RING_TILES - 1)) * RING_TILES + (tx & (RING_TILES - 1))

/** Distance from the camera to the nearest and to the farthest point of [start, start + size] on one axis. */
const nearestOn = (start: number, size: number, camera: number): number => Math.max(start - camera, camera - start - size, 0)
const farthestOn = (start: number, size: number, camera: number): number => Math.max(Math.abs(start - camera), Math.abs(start + size - camera))

export class FarLandTiles {
  /** Of the picked tiles, `TILE_RECORD` integers each. */
  readonly records = new Int32Array(MAX_TILES * TILE_RECORD)
  count = 0
  /** Changes when the picked tiles do. */
  version = 0
  /** No land is missing nearer than this (blocks sideways from the camera, at most `reach`), by direction. */
  readonly completeIn = new Float32Array(LAND_DIRECTIONS)
  private readonly isKnown = new Uint8Array(LAND_DIRECTIONS)

  private reach = 0
  /** How far away (blocks) there are cells of one block. */
  fineUntil = Infinity
  private cameraX = 0
  private cameraZ = 0
  private placed = false
  private changed = true
  /** First tile of the square kept of each level. */
  private readonly startX = new Int32Array(FAR_LAND_LEVELS)
  private readonly startZ = new Int32Array(FAR_LAND_LEVELS)
  /** Per chunk of the coarsest square: for which levels its cells are there or asked for, and whether it is covered. */
  private readonly chunks = new Uint8Array(RING_CHUNKS * RING_CHUNKS)
  private readonly tops = new Int16Array(RING_CHUNKS * RING_CHUNKS)
  private readonly lows = new Int16Array(RING_CHUNKS * RING_CHUNKS)
  /** Also those outside of the square: they can come into it. */
  private readonly covered = new Map<string, [number, number]>()
  private wantedFrom = 0
  private readonly levels = new ColumnLevels()
  private readonly states = Array.from({ length: FAR_LAND_LEVELS }, () => new Uint8Array(TILES_PER_LEVEL))

  /** `crowns` are in the same places as the cells they are above. */
  constructor(
    private readonly cells: CellWriter,
    private readonly crowns: CellWriter
  ) {}

  /**
   * Once per frame. `reach`: how far land is drawn, `fineUntil`: how far away with cells of one block (twice as far with cells of two),
   * both in blocks. Returns whether other tiles have to be picked for it.
   */
  moveTo(x: number, z: number, reach: number, fineUntil = Infinity): boolean {
    const wantedReach = Math.min(reach, MAX_REACH)
    const sameChunk = Math.floor(x / 16) === Math.floor(this.cameraX / 16) && Math.floor(z / 16) === Math.floor(this.cameraZ / 16)
    if (this.placed && sameChunk && wantedReach === this.reach && fineUntil === this.fineUntil) return false
    this.cameraX = x
    this.cameraZ = z
    this.reach = wantedReach
    this.fineUntil = fineUntil
    this.changed = true
    this.wantedFrom = 0
    this.placeSquares()
    return true
  }

  private placeSquares(): void {
    let moved = false
    for (let level = 0; level < FAR_LAND_LEVELS; level++) {
      const size = 16 << level
      const startX = Math.round(this.cameraX / size) - RING_TILES / 2
      const startZ = Math.round(this.cameraZ / size) - RING_TILES / 2
      const oldX = this.startX[level]!
      const oldZ = this.startZ[level]!
      if (this.placed && startX === oldX && startZ === oldZ) continue
      moved = true
      this.startX[level] = startX
      this.startZ[level] = startZ
      if (!this.placed) continue
      // the tiles that are outside now: their place belongs to another one
      for (let tz = oldZ; tz < oldZ + RING_TILES; tz++) {
        for (let tx = oldX; tx < oldX + RING_TILES; tx++) {
          if (!this.keeps(level, tx, tz)) this.forgetTile(level, tx, tz)
        }
      }
    }
    if (!this.placed) this.chunks.fill(0)
    this.placed = true
    if (moved) for (const [cx, cz] of this.covered.values()) if (this.keepsChunk(cx, cz)) this.chunks[chunkEntry(cx, cz)]! |= COVERED
  }

  private forgetTile(level: number, tx: number, tz: number): void {
    const keep = level === COARSEST ? 0 : ~((PRESENT | ASKED) << level)
    const side = 1 << level
    for (let z = 0; z < side; z++) for (let x = 0; x < side; x++) this.chunks[chunkEntry(tx * side + x, tz * side + z)]! &= keep
  }

  private keeps(level: number, tx: number, tz: number): boolean {
    const x = tx - this.startX[level]!
    const z = tz - this.startZ[level]!
    return x >= 0 && x < RING_TILES && z >= 0 && z < RING_TILES
  }

  private keepsChunk(cx: number, cz: number): boolean {
    return this.placed && this.keeps(COARSEST, cx >> COARSEST, cz >> COARSEST)
  }

  /** Land arrived or changed. Chunks out of range are ignored, they are asked for when the camera comes near. */
  addColumn(cx: number, cz: number, cells: Uint32Array): void {
    if (!this.keepsChunk(cx, cz)) return
    this.levels.fill(cells)
    const entry = chunkEntry(cx, cz)
    for (let level = 0; level < FAR_LAND_LEVELS; level++) {
      const tx = cx >> level
      const tz = cz >> level
      if (!this.keeps(level, tx, tz)) continue
      // the cells of a chunk are next to each other
      const count = (16 >> level) ** 2
      const side = (1 << level) - 1
      const inTile = ((cz & side) << level) + (cx & side)
      const start = (level * TILES_PER_LEVEL + tileSlot(tx, tz)) * TILE_CELLS + inTile * count
      this.cells.write(start, this.levels.words[level]!, count)
      if (level < CROWN_LEVELS) this.crowns.write(start, this.levels.crowns[level]!, count)
      this.chunks[entry]! |= PRESENT << level
    }
    this.tops[entry] = this.levels.maxTop
    this.lows[entry] = this.levels.minLow
    this.changed = true
  }

  /** The source does not know this chunk any more. */
  removeColumn(cx: number, cz: number): void {
    if (!this.keepsChunk(cx, cz)) return
    this.chunks[chunkEntry(cx, cz)]! &= COVERED
    this.changed = true
  }

  /** Another world: all land is gone and asked for again. */
  clear(): void {
    for (let i = 0; i < this.chunks.length; i++) this.chunks[i]! &= COVERED
    this.wantedFrom = 0
    this.changed = true
  }

  /** The real chunk is completely on screen, or not any more. */
  setCovered(cx: number, cz: number, covered: boolean): void {
    const key = `${cx},${cz}`
    if (covered === this.covered.has(key)) return
    if (covered) this.covered.set(key, [cx, cz])
    else this.covered.delete(key)
    this.changed = true
    if (!this.keepsChunk(cx, cz)) return
    if (covered) this.chunks[chunkEntry(cx, cz)]! |= COVERED
    else this.chunks[chunkEntry(cx, cz)]! &= ~COVERED
  }

  /** Up to `limit` chunks (cx, cz pairs) whose cells are missing, nearest first. Each is asked for once until it goes out of range. */
  takeWanted(limit: number): Int32Array {
    const out: number[] = []
    const { offsets } = spiral()
    const cameraCx = Math.floor(this.cameraX / 16)
    const cameraCz = Math.floor(this.cameraZ / 16)
    const maxChunks = this.reach / 16 + 2
    for (; this.wantedFrom < offsets.length && out.length < limit * 2; this.wantedFrom += 2) {
      const dx = offsets[this.wantedFrom]!
      const dz = offsets[this.wantedFrom + 1]!
      if (dx * dx + dz * dz > maxChunks * maxChunks) break
      const cx = cameraCx + dx
      const cz = cameraCz + dz
      if (!this.keepsChunk(cx, cz)) continue
      const entry = chunkEntry(cx, cz)
      const state = this.chunks[entry]!
      let missing = 0
      for (let level = 0; level < FAR_LAND_LEVELS; level++) {
        if ((state & ((PRESENT | ASKED) << level)) === 0 && this.keeps(level, cx >> level, cz >> level)) missing |= ASKED << level
      }
      if (missing === 0) continue
      this.chunks[entry]! |= missing
      out.push(cx, cz)
    }
    return Int32Array.from(out)
  }

  /**
   * Like `takeWanted`, but only chunks near the camera of which nothing but coarse cells is there: while the player moves they come near
   * faster than real chunks are made, and blocks of four next to the player look like walls.
   */
  takeCoarse(limit: number): Int32Array {
    const out: number[] = []
    const { offsets } = spiral()
    const cameraCx = Math.floor(this.cameraX / 16)
    const cameraCz = Math.floor(this.cameraZ / 16)
    for (let i = 0; i < offsets.length && out.length < limit * 2; i += 2) {
      const dx = offsets[i]!
      const dz = offsets[i + 1]!
      if (dx * dx + dz * dz > (RING_TILES / 2) ** 2) break
      const [cx, cz] = [cameraCx + dx, cameraCz + dz]
      if (!this.keeps(0, cx, cz)) continue
      const entry = chunkEntry(cx, cz)
      const state = this.chunks[entry]!
      if ((state & (PRESENT | ASKED | COVERED)) !== 0 || (state & (PRESENT << COARSEST)) === 0) continue
      for (let level = 0; level < COARSEST; level++)
        if ((state & (PRESENT << level)) === 0 && this.keeps(level, cx >> level, cz >> level)) this.chunks[entry]! |= ASKED << level
      out.push(cx, cz)
    }
    return Int32Array.from(out)
  }

  /** The same in all directions. */
  get completeUntil(): number {
    return Math.min(...this.completeIn)
  }

  /** Whether `select` has anything to do. */
  get outdated(): boolean {
    return this.changed
  }

  /** Picks the tiles to draw. */
  select(): void {
    this.changed = false
    this.version++
    this.count = 0
    for (const states of this.states) states.fill(NONE)
    if (!this.placed || this.reach <= 0) {
      this.completeIn.fill(0)
      return
    }
    const x0 = this.startX[COARSEST]!
    const z0 = this.startZ[COARSEST]!
    for (let tz = z0; tz < z0 + RING_TILES; tz++) for (let tx = x0; tx < x0 + RING_TILES; tx++) this.pick(COARSEST, tx, tz)
    for (let i = 0; i < this.count; i++) this.finishRecord(i * TILE_RECORD)
    this.findMissing()
  }

  private pick(level: number, tx: number, tz: number): void {
    const size = 16 << level
    if (Math.hypot(nearestOn(tx * size, size, this.cameraX), nearestOn(tz * size, size, this.cameraZ)) > this.reach + CAMERA_SLACK) return
    const mask = this.drawnChunks(level, tx, tz)
    if (mask === 0) return
    const slot = tileSlot(tx, tz)
    if (level > 0 && this.canSplit(level, tx, tz, mask)) {
      this.states[level]![slot] = SPLIT
      for (let i = 0; i < 4; i++) this.pick(level - 1, tx * 2 + (i & 1), tz * 2 + (i >> 1))
      return
    }
    this.states[level]![slot] = DRAWN
    this.records.set([tx, tz, level, 0, mask], this.count * TILE_RECORD)
    this.count++
  }

  /** The chunks of a tile whose cells are there and that are not covered, one bit each. */
  private drawnChunks(level: number, tx: number, tz: number): number {
    const side = 1 << level
    let mask = 0
    for (let z = 0; z < side; z++) {
      for (let x = 0; x < side; x++) if (this.isDrawable(level, tx * side + x, tz * side + z)) mask |= 1 << (x + (z << level))
    }
    return mask
  }

  private isDrawable(level: number, cx: number, cz: number): boolean {
    return (this.chunks[chunkEntry(cx, cz)]! & ((PRESENT << level) | COVERED)) === PRESENT << level
  }

  private canSplit(level: number, tx: number, tz: number, mask: number): boolean {
    const size = 16 << level
    const finer = level - 1
    if (Math.hypot(nearestOn(tx * size, size, this.cameraX), nearestOn(tz * size, size, this.cameraZ)) >= this.fineUntil * (1 << finer)) return false
    const kept = (RING_TILES / 2) * (16 << finer)
    if (Math.hypot(farthestOn(tx * size, size, this.cameraX), farthestOn(tz * size, size, this.cameraZ)) > kept) return false
    if (!this.keeps(finer, tx * 2, tz * 2) || !this.keeps(finer, tx * 2 + 1, tz * 2 + 1)) return false
    const side = 1 << level
    for (let i = 0; i < side * side; i++) {
      if ((mask >> i) & 1 && !this.isDrawable(finer, tx * side + (i & (side - 1)), tz * side + (i >> level))) return false
    }
    return true
  }

  /** The parts that need all tiles to be picked: what is beyond the edges. */
  private finishRecord(at: number): void {
    const { records } = this
    const tx = records[at]!
    const tz = records[at + 1]!
    const level = records[at + 2]!
    const mask = records[at + 4]!
    const side = 1 << level
    let top = -TOP_BIAS
    let low = TOP_BIAS
    for (let i = 0; i < side * side; i++) {
      const entry = chunkEntry(tx * side + (i & (side - 1)), tz * side + (i >> level))
      if ((mask >> i) & 1) {
        top = Math.max(top, this.tops[entry]!)
        low = Math.min(low, this.lows[entry]!)
      } else low = -TOP_BIAS // an open wall
    }
    records[at + 3] = top

    let edges = 0
    for (let direction = 0; direction < 4; direction++) {
      const alongZ = direction < 2
      const step = direction % 2 === 0 ? 1 : -1
      const nx = tx + (alongZ ? step : 0)
      const nz = tz + (alongZ ? 0 : step)
      const state = this.keeps(level, nx, nz) ? this.states[level]![tileSlot(nx, nz)]! : NONE
      if (state === NONE) {
        low = -TOP_BIAS
        continue
      }
      const near = step === 1 ? 0 : side - 1
      for (let i = 0; i < side; i++) {
        const cx = nx * side + (alongZ ? near : i)
        const cz = nz * side + (alongZ ? i : near)
        if (!this.isDrawable(level, cx, cz)) {
          low = -TOP_BIAS
          continue
        }
        low = Math.min(low, this.lows[chunkEntry(cx, cz)]!)
        edges |= (state === SPLIT ? Beyond.finer : Beyond.same) << ((direction * 4 + i) * 2)
      }
    }
    records[at + 5] = edges
    // next to nothing a wall goes down `VOID_WALL`
    records[at + 6] = low === -TOP_BIAS ? low : low - VOID_WALL
  }

  private findMissing(): void {
    const { completeIn, isKnown } = this
    const { offsets, directions } = spiral()
    const cameraCx = Math.floor(this.cameraX / 16)
    const cameraCz = Math.floor(this.cameraZ / 16)
    completeIn.fill(this.reach)
    isKnown.fill(0)
    let open = LAND_DIRECTIONS
    for (let i = 0; i < offsets.length && open > 0; i += 2) {
      const cx = cameraCx + offsets[i]!
      const cz = cameraCz + offsets[i + 1]!
      if (this.keepsChunk(cx, cz) && (this.chunks[chunkEntry(cx, cz)]! & ((PRESENT << COARSEST) | COVERED)) !== 0) continue
      const distance = Math.min(this.reach, Math.hypot(nearestOn(cx * 16, 16, this.cameraX), nearestOn(cz * 16, 16, this.cameraZ)))
      for (let n = 0; n < directions[i + 1]!; n++) {
        const direction = (directions[i]! + n) % LAND_DIRECTIONS
        if (isKnown[direction]) continue
        isKnown[direction] = 1
        completeIn[direction] = distance
        open--
      }
    }
  }
}
