/**
 * Section visibility flood fill (vanilla `SectionOcclusionGraph`, "Smart Cull") on typed arrays.
 *
 * Same result as `three/occlusion/sectionOcclusionGraph.ts`, which keeps a string-keyed Map entry per
 * section: at render distance 16 (26k sections) one rebuild there takes ~20 ms on a fast desktop, a
 * dropped frame at every section border the player crosses. Here a section is an index into a
 * wrapped grid of columns, so a rebuild touches no strings and allocates nothing.
 *
 * The result is `hidden`: one bit per section, ready to upload for a GPU cull pass. Sections the grid does
 * not know have a 0 there, so whatever goes wrong shows too much, never a hole.
 */

import { VISIBILITY_SET_ALL_TRUE } from '../mesher-shared/visibilitySet'

/** Columns per side of the wrapped grid: covers render distance 63. */
export const OCCLUSION_GRID_SIZE = 128
const GRID_BITS = 7
const GRID_MASK = OCCLUSION_GRID_SIZE - 1
const COLUMNS = OCCLUSION_GRID_SIZE * OCCLUSION_GRID_SIZE
/** Mask words reserved per column, so worlds up to 64 sections (1024 blocks) tall are supported. */
export const OCCLUSION_MASK_WORDS = 2
export const OCCLUSION_MAX_HEIGHT = OCCLUSION_MASK_WORDS * 32

const FACES = 6
const ALL_FACES = 0x3f
/** Direction order of `mesher-shared/visibilitySet`: DOWN, UP, NORTH, SOUTH, WEST, EAST; opposites differ in bit 0. */
const DOWN = 0
const UP = 1
const NORTH = 2
const SOUTH = 3
const WEST = 4
const EAST = 5

// per section, during a rebuild: directions it was entered by (bits 0..5), directions travelled (6..11), reached (12)
const DIRS_SHIFT = 6
const REACHED = 1 << 12

/** Spread the rebuilds that can only hide more: until they run a few hidden sections are still drawn. */
const SHRINK_INTERVAL_MS = 250
/** New columns are drawn at once (they start without hidden bits); what they open a view to may follow this much later. */
const GROW_INTERVAL_MS = 100

export class OcclusionGrid {
  /** Bit `y` of the column's words = the section cannot be seen. Indexed `(cz & 127) << 7 | (cx & 127)`, times `OCCLUSION_MASK_WORDS`. */
  readonly hidden = new Uint32Array(COLUMNS * OCCLUSION_MASK_WORDS)
  /** Bumped whenever `hidden` changed. */
  version = 0
  lastRebuildMs = 0
  visitedSections = 0

  private minSectionY = 0
  private height = 0
  private readonly loaded = new Uint8Array(COLUMNS)
  private readonly columnX = new Int32Array(COLUMNS)
  private readonly columnZ = new Int32Array(COLUMNS)
  /** Columns that wanted a grid cell another loaded column holds; culling is off while there are any. */
  private readonly collided = new Set<string>()
  /** For each section, the faces that can be seen through it from each of its 6 faces. */
  private exits = new Uint8Array(0)
  private state = new Uint16Array(0)
  private queue = new Int32Array(0)

  private opened = false
  private grown = false
  private shrunk = false
  private lastRebuildAt = Number.NEGATIVE_INFINITY
  private cameraX = Number.NaN
  private cameraY = Number.NaN
  private cameraZ = Number.NaN

  /** World height in sections. Drops everything when it changes. */
  configure(minSectionY: number, height: number): void {
    if (this.minSectionY === minSectionY && this.height === height) return
    this.minSectionY = minSectionY
    this.height = height
    const cells = height <= OCCLUSION_MAX_HEIGHT ? COLUMNS * height : 0
    this.exits = new Uint8Array(cells * FACES)
    this.state = new Uint16Array(cells)
    this.queue = new Int32Array(cells)
    this.clear()
  }

  /** False when the world does not fit the grid: everything has to be drawn. */
  get usable(): boolean {
    return this.state.length > 0 && this.collided.size === 0
  }

  get minY(): number {
    return this.minSectionY
  }

  get sectionsPerColumn(): number {
    return this.height
  }

  clear(): void {
    this.loaded.fill(0)
    this.collided.clear()
    this.hidden.fill(0)
    this.version++
    this.opened = false
    this.grown = false
    this.shrunk = false
    this.cameraX = Number.NaN
  }

  private cellOf(cx: number, cz: number): number {
    return ((cz & GRID_MASK) << GRID_BITS) | (cx & GRID_MASK)
  }

  private holds(cell: number, cx: number, cz: number): boolean {
    return this.loaded[cell] === 1 && this.columnX[cell] === cx && this.columnZ[cell] === cz
  }

  hasColumn(cx: number, cz: number): boolean {
    return this.holds(this.cellOf(cx, cz), cx, cz)
  }

  /** Registers a loaded column. Its sections are see-through and visible until their meshes say otherwise. */
  addColumn(cx: number, cz: number): void {
    if (this.state.length === 0) return
    const cell = this.cellOf(cx, cz)
    if (this.loaded[cell] === 1) {
      if (this.columnX[cell] !== cx || this.columnZ[cell] !== cz) this.collided.add(`${cx},${cz}`)
      return
    }
    this.loaded[cell] = 1
    this.columnX[cell] = cx
    this.columnZ[cell] = cz
    this.exits.fill(ALL_FACES, cell * this.height * FACES, (cell + 1) * this.height * FACES)
    this.grown = true
  }

  removeColumn(cx: number, cz: number): void {
    if (this.collided.delete(`${cx},${cz}`)) return
    const cell = this.cellOf(cx, cz)
    if (!this.holds(cell, cx, cz)) return
    this.loaded[cell] = 0
    this.hidden.fill(0, cell * OCCLUSION_MASK_WORDS, (cell + 1) * OCCLUSION_MASK_WORDS)
    this.version++
    this.shrunk = true
  }

  /** Face connectivity of a meshed section (packed `VisibilitySet`; undefined = see-through). */
  setSection(cx: number, sectionY: number, cz: number, visibilitySet: number = VISIBILITY_SET_ALL_TRUE): void {
    const y = sectionY - this.minSectionY
    const cell = this.cellOf(cx, cz)
    if (y < 0 || y >= this.height || this.state.length === 0 || !this.holds(cell, cx, cz)) return
    const base = (cell * this.height + y) * FACES
    // 36 bits, `from + to * 6`: more than bitwise operators take, so the row of each face is cut out by division
    let rest = visibilitySet
    for (let face = 0; face < FACES; face++) {
      const row = rest % 64
      rest = (rest - row) / 64
      const previous = this.exits[base + face]!
      if (row === previous) continue
      this.exits[base + face] = row
      if (row & ~previous) this.opened = true
      else this.shrunk = true
    }
  }

  /** Whether the last rebuild reached the section. Unknown sections count as visible. */
  isVisible(cx: number, sectionY: number, cz: number): boolean {
    const y = sectionY - this.minSectionY
    const cell = this.cellOf(cx, cz)
    if (y < 0 || y >= this.height || !this.holds(cell, cx, cz)) return true
    return ((this.hidden[cell * OCCLUSION_MASK_WORDS + (y >> 5)]! >>> (y & 31)) & 1) === 0
  }

  /**
   * Once per frame: rebuilds when something that matters changed. At once when the camera entered another
   * section or a block change opened a new view (a hole would show until then); the rest is spread out.
   */
  update(cameraSectionX: number, cameraSectionY: number, cameraSectionZ: number, now: number): void {
    if (!this.usable) return
    const moved = cameraSectionX !== this.cameraX || cameraSectionY !== this.cameraY || cameraSectionZ !== this.cameraZ
    const since = now - this.lastRebuildAt
    if (!moved && !this.opened && !(this.grown && since >= GROW_INTERVAL_MS) && !(this.shrunk && since >= SHRINK_INTERVAL_MS)) return
    this.cameraX = cameraSectionX
    this.cameraY = cameraSectionY
    this.cameraZ = cameraSectionZ
    this.rebuild(cameraSectionX, cameraSectionY, cameraSectionZ)
    this.lastRebuildAt = now
    this.opened = false
    this.grown = false
    this.shrunk = false
  }

  rebuild(cameraX: number, cameraSectionY: number, cameraZ: number): void {
    const start = performance.now()
    const { height, state, queue, exits, hidden, loaded, columnX, columnZ } = this
    state.fill(0)
    for (let cell = 0; cell < COLUMNS; cell++)
      hidden.fill(loaded[cell] === 1 ? 0xff_ff_ff_ff : 0, cell * OCCLUSION_MASK_WORDS, (cell + 1) * OCCLUSION_MASK_WORDS)

    let tail = 0
    const cameraCell = this.cellOf(cameraX, cameraZ)
    const cameraY = cameraSectionY - this.minSectionY
    if (cameraY >= 0 && cameraY < height && this.holds(cameraCell, cameraX, cameraZ)) {
      const index = cameraCell * height + cameraY
      state[index] = REACHED
      queue[tail++] = index
    } else {
      tail = this.seedFromEdge(cameraX, cameraSectionY, cameraZ)
    }

    for (let head = 0; head < tail; head++) {
      const index = queue[head]!
      const cell = (index / height) | 0
      const y = index - cell * height
      hidden[cell * OCCLUSION_MASK_WORDS + (y >> 5)]! &= ~(1 << (y & 31))

      const flags = state[index]!
      const sources = flags & ALL_FACES
      const dirs = (flags >> DIRS_SHIFT) & ALL_FACES

      // entered travelling in direction d = through the face opposite to d
      let exit = sources === 0 ? ALL_FACES : 0
      if (sources !== 0) {
        const base = index * FACES
        for (let d = 0; d < FACES; d++) if (sources & (1 << d)) exit |= exits[base + (d ^ 1)]!
      }

      for (let d = 0; d < FACES; d++) {
        if (!(exit & (1 << d)) || dirs & (1 << (d ^ 1))) continue
        let next: number
        if (d === DOWN) {
          if (y === 0) continue
          next = index - 1
        } else if (d === UP) {
          if (y === height - 1) continue
          next = index + 1
        } else {
          const cx = columnX[cell]! + (d === EAST ? 1 : d === WEST ? -1 : 0)
          const cz = columnZ[cell]! + (d === SOUTH ? 1 : d === NORTH ? -1 : 0)
          const nextCell = ((cz & GRID_MASK) << GRID_BITS) | (cx & GRID_MASK)
          if (loaded[nextCell] !== 1 || columnX[nextCell] !== cx || columnZ[nextCell] !== cz) continue
          next = nextCell * height + y
        }
        if (state[next]! & REACHED) {
          state[next]! |= 1 << d
        } else {
          state[next] = REACHED | (1 << d) | ((dirs | (1 << d)) << DIRS_SHIFT)
          queue[tail++] = next
        }
      }
    }

    this.visitedSections = tail
    this.version++
    this.lastRebuildMs = performance.now() - start
  }

  /** Camera above / below the world (or over an unloaded column): start from every loaded column's edge section, nearest first. */
  private seedFromEdge(cameraX: number, cameraSectionY: number, cameraZ: number): number {
    const { height, state, queue, loaded, columnX, columnZ } = this
    const below = cameraSectionY < this.minSectionY
    const y = below ? 0 : height - 1
    const entry = 1 << (below ? UP : DOWN)
    const cells: number[] = []
    for (let cell = 0; cell < COLUMNS; cell++) if (loaded[cell] === 1) cells.push(cell)
    const distance = (cell: number) => (columnX[cell]! - cameraX) ** 2 + (columnZ[cell]! - cameraZ) ** 2
    cells.sort((a, b) => distance(a) - distance(b))
    let tail = 0
    for (const cell of cells) {
      const dx = columnX[cell]! - cameraX
      const dz = columnZ[cell]! - cameraZ
      let dirs = entry
      if (dx > 0) dirs |= 1 << EAST
      else if (dx < 0) dirs |= 1 << WEST
      if (dz > 0) dirs |= 1 << SOUTH
      else if (dz < 0) dirs |= 1 << NORTH
      const index = cell * height + y
      state[index] = REACHED | entry | (dirs << DIRS_SHIFT)
      queue[tail++] = index
    }
    return tail
  }
}
