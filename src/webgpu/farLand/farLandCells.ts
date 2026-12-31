/**
 * The data of the far land: one cell per block column, and the coarser copies for farther away. On top of a cell there can be a second
 * one that does not reach down to it: the crown of a tree.
 *
 * A chunk comes from the source as 16x16 cells and then their 16x16 crowns, two words each, at `(x + z * 16) * 2`:
 *
 *   word 0: r | g << 8 | b << 16 | light << 24   (colour as displayed, already tinted; light: block low half, sky high half)
 *   word 1: (top + 4096) | flags << 13           (top: y of the highest block + 1; flag bit 0: water, bit 1: there is soil below the block)
 *
 * Both words 0: there is no block in this column (void), or no crown. The upper half of word 1 is how far something is below the top: of a
 * crown its lower side; of a cell the lowest part, which only coarse ones have (0 from the source): next to a finer level a wall has to
 * reach down to there.
 */

/** 1, 2 and 4 blocks per cell. */
export const FAR_LAND_LEVELS = 3
/** The levels that have crowns: up to 512 blocks. In the coarsest one trees are solid, the gap below them is too small to see there. */
export const CROWN_LEVELS = FAR_LAND_LEVELS - 1
export const WORDS_PER_CELL = 2
const LAYER_WORDS = 16 * 16 * WORDS_PER_CELL
/** Words of a chunk as the source gives it: cells and crowns. */
export const COLUMN_WORDS = LAYER_WORDS * 2

export const TOP_BIAS = 4096
export const TOP_MASK = 0x1f_ff
export const WATER_BIT = 13
export const SOIL_BIT = 14
export const DROP_SHIFT = 16

export const cellTop = (word1: number): number => (word1 & TOP_MASK) - TOP_BIAS
const isWater = (word1: number): boolean => ((word1 >>> WATER_BIT) & 1) === 1
const hasSoil = (word1: number): boolean => ((word1 >>> SOIL_BIT) & 1) === 1
const cellLow = (word1: number): number => cellTop(word1) - (word1 >>> DROP_SHIFT)

export function packCell(
  r: number,
  g: number,
  b: number,
  blockLight: number,
  skyLight: number,
  top: number,
  water = false,
  low = top,
  soil = false
): [number, number] {
  const word0 = (r | (g << 8) | (b << 16) | (blockLight << 24) | (skyLight << 28)) >>> 0
  const word1 = ((top + TOP_BIAS) | (water ? 1 << WATER_BIT : 0) | (soil ? 1 << SOIL_BIT : 0) | ((top - low) << DROP_SHIFT)) >>> 0
  return [word0, word1]
}

/** Half as many cells per side: the average of 2x2, where water and land do not mix (the more common one wins). */
export function halveCells(source: Uint32Array, side: number, out: Uint32Array): void {
  const half = side / 2
  for (let z = 0; z < half; z++) {
    for (let x = 0; x < half; x++) {
      const first = (z * 2 * side + x * 2) * WORDS_PER_CELL
      const parts = [first, first + WORDS_PER_CELL, first + side * WORDS_PER_CELL, first + (side + 1) * WORDS_PER_CELL]
      let filled = 0
      let waters = 0
      let low = Number.POSITIVE_INFINITY
      for (const at of parts) {
        const word1 = source[at + 1]!
        if (word1 === 0) continue
        filled++
        if (isWater(word1)) waters++
        low = Math.min(low, cellLow(word1))
      }
      const target = (z * half + x) * WORDS_PER_CELL
      if (filled < 2) {
        out[target] = 0
        out[target + 1] = 0
        continue
      }
      const water = waters * 2 >= filled
      let r = 0
      let g = 0
      let b = 0
      let blockLight = 0
      let skyLight = 0
      let top = 0
      let soils = 0
      let n = 0
      for (const at of parts) {
        const word1 = source[at + 1]!
        if (word1 === 0 || isWater(word1) !== water) continue
        const word0 = source[at]!
        r += word0 & 0xff
        g += (word0 >>> 8) & 0xff
        b += (word0 >>> 16) & 0xff
        blockLight += (word0 >>> 24) & 0xf
        skyLight += word0 >>> 28
        top += cellTop(word1)
        if (hasSoil(word1)) soils++
        n++
      }
      const mean = (sum: number) => Math.round(sum / n)
      const cell = packCell(mean(r), mean(g), mean(b), mean(blockLight), mean(skyLight), mean(top), water, low, soils * 2 >= n)
      out[target] = cell[0]
      out[target + 1] = cell[1]
    }
  }
}

/** Colours and light halfway between two words 0. */
const meanOfWords = (a: number, b: number): number => ((a & b) + (((a ^ b) & 0xee_fe_fe_fe) >>> 1)) >>> 0

/**
 * Coarser cells below crowns: where one of the four has a trunk the coarse one is a trunk as well, or else the crown would hang in the air.
 * It is twice as wide as the real one, so its colour is half that of the ground: birches would be white dots. `cells` have been halved already.
 */
function keepTrunks(source: Uint32Array, sourceCrowns: Uint32Array, side: number, cells: Uint32Array, crowns: Uint32Array): void {
  const half = side / 2
  for (let at = 0; at < source.length; at += WORDS_PER_CELL) {
    const crown = sourceCrowns[at + 1]!
    const word1 = source[at + 1]!
    if (crown === 0 || cellTop(word1) < cellLow(crown)) continue
    const cell = at / WORDS_PER_CELL
    const target = ((cell >> 1) % half) + (Math.floor(cell / side) >> 1) * half
    if (crowns[target * WORDS_PER_CELL + 1] === 0) continue
    const low = cellLow(cells[target * WORDS_PER_CELL + 1]!)
    // The coarse crown is an average and can begin lower than this one. A trunk in it would have its walls where those of the crown are, and
    // both would flicker.
    const top = Math.max(Math.min(cellTop(word1), cellLow(crowns[target * WORDS_PER_CELL + 1]!)), low)
    cells[target * WORDS_PER_CELL] = meanOfWords(cells[target * WORDS_PER_CELL]!, source[at]!)
    cells[target * WORDS_PER_CELL + 1] = ((word1 & 0xe0_00) | (top + TOP_BIAS) | ((top - low) << DROP_SHIFT)) >>> 0
  }
}

/** On a slope the averages of the ground and of the crowns can overlap. Both would flicker there, so the crown begins where the ground ends. */
function liftCrowns(cells: Uint32Array, crowns: Uint32Array): void {
  for (let at = 0; at < crowns.length; at += WORDS_PER_CELL) {
    const crown = crowns[at + 1]!
    const ground = cellTop(cells[at + 1]!)
    if (crown === 0 || ground <= cellLow(crown)) continue
    const height = cellTop(crown) - ground
    if (height <= 0) crowns[at] = crowns[at + 1] = 0
    else crowns[at + 1] = ((crown & 0xff_ff) | (height << DROP_SHIFT)) >>> 0
  }
}

/** Trees as solid columns: the crown reaches down to the ground. */
function mergeCrowns(cells: Uint32Array, crowns: Uint32Array, out: Uint32Array): void {
  for (let at = 0; at < cells.length; at += WORDS_PER_CELL) {
    const crown = crowns[at + 1]!
    out[at] = crown === 0 ? cells[at]! : crowns[at]!
    out[at + 1] = crown === 0 ? cells[at + 1]! : ((crown & 0xff_ff) | ((cellTop(crown) - cellLow(cells[at + 1]!)) << DROP_SHIFT)) >>> 0
  }
}

/** Side of a chunk with one more cell around it. */
const PADDED = 18

/** Heights of the cells of a chunk (`above`: or of what is above them, if there is any) and around it: what is there is not known, so slopes go on. */
function heightsAround(cells: Uint32Array, above: Uint32Array | undefined, out: Int32Array): void {
  for (let cell = 0; cell < 256; cell++) {
    const word1 = above?.[cell * WORDS_PER_CELL + 1] || cells[cell * WORDS_PER_CELL + 1]!
    out[(cell >> 4) * PADDED + (cell & 15) + PADDED + 1] = word1 & TOP_MASK
  }
  for (let row = PADDED; row < 17 * PADDED; row += PADDED) {
    out[row] = 2 * out[row + 1]! - out[row + 2]!
    out[row + 17] = 2 * out[row + 16]! - out[row + 15]!
  }
  const last = 17 * PADDED
  for (let x = 0; x < PADDED; x++) {
    out[x] = 2 * out[x + PADDED]! - out[x + 2 * PADDED]!
    out[last + x] = 2 * out[last + x - PADDED]! - out[last + x - 2 * PADDED]!
  }
}

/**
 * How bright the top of a block is on average (of 256) with the shaded corners of the block shader, by which of the columns around it are
 * higher: 1 = east, 2 = west, 4 = south, 8 = north, 16 = south east, 32 = south west, 64 = north east, 128 = north west.
 */
const TOP_SHADES = Uint16Array.from({ length: 256 }, (_, higher) => {
  const corner = (sideA: number, sideB: number, between: number) => {
    const [a, b, c] = [sideA, sideB, between].map(bit => ((higher & bit) === 0 ? 0 : 1)) as [number, number, number]
    const open = a + b === 2 ? 0 : 3 - a - b - c
    return 0.4 + 0.2 * open
  }
  return Math.round((256 * (corner(1, 4, 16) + corner(2, 4, 32) + corner(1, 8, 64) + corner(2, 8, 128))) / 4)
})

/**
 * Makes the cells of one block as dark as their tops are on average (`TOP_SHADES`). Coarser cells get their colour from them: they have no
 * shaded corners of their own, and hills without any look flat.
 */
function shadeTops(cells: Uint32Array, heights: Int32Array, out: Uint32Array): void {
  for (let at = 0; at < LAYER_WORDS; at += WORDS_PER_CELL) {
    const word0 = cells[at]!
    const word1 = cells[at + 1]!
    out[at] = word0
    out[at + 1] = word1
    if (word1 === 0 || isWater(word1)) continue
    const own = (at >> 5) * PADDED + ((at >> 1) & 15) + PADDED + 1
    const top = word1 & TOP_MASK
    // the sign bit of each difference: a branch per column would take longer than all the rest
    const higher =
      ((top - heights[own + 1]!) >>> 31) |
      (((top - heights[own - 1]!) >>> 31) << 1) |
      (((top - heights[own + PADDED]!) >>> 31) << 2) |
      (((top - heights[own - PADDED]!) >>> 31) << 3) |
      (((top - heights[own + PADDED + 1]!) >>> 31) << 4) |
      (((top - heights[own + PADDED - 1]!) >>> 31) << 5) |
      (((top - heights[own - PADDED + 1]!) >>> 31) << 6) |
      (((top - heights[own - PADDED - 1]!) >>> 31) << 7)
    if (higher === 0) continue
    const shade = TOP_SHADES[higher]!
    // red and blue at once, 8 bits apart
    const redBlue = (((word0 & 0xff_00_ff) * shade + 0x80_00_80) / 256) & 0xff_00_ff
    const green = (((word0 & 0xff_00) * shade + 0x80_00) / 256) & 0xff_00
    out[at] = ((word0 & 0xff_00_00_00) | redBlue | green) >>> 0
  }
}

/** The cells of one chunk for every level; reused for the next one. */
export class ColumnLevels {
  readonly words = Array.from({ length: FAR_LAND_LEVELS }, (_, level) => new Uint32Array((16 >> level) ** 2 * WORDS_PER_CELL))
  readonly crowns = this.words.slice(0, CROWN_LEVELS).map(words => new Uint32Array(words.length))
  private readonly merged = new Uint32Array(this.crowns.at(-1)!.length)
  private readonly heights = new Int32Array(PADDED * PADDED)
  /** The cells and crowns of one block as the coarser ones see them. */
  private readonly shaded = [new Uint32Array(LAYER_WORDS), new Uint32Array(LAYER_WORDS)] as const
  maxTop = 0
  /** Of all cells with land, the lowest height in them. */
  minLow = 0

  fill(cells: Uint32Array): void {
    if (cells.length !== COLUMN_WORDS) throw new Error(`far land: a column has ${COLUMN_WORDS} words, got ${cells.length}`)
    const [full] = this.words as [Uint32Array]
    const [crowns] = this.crowns as [Uint32Array]
    this.maxTop = -TOP_BIAS
    this.minLow = TOP_BIAS
    crowns.set(cells.subarray(LAYER_WORDS))
    for (let i = 0; i < LAYER_WORDS; i += WORDS_PER_CELL) {
      // the upper half is ours
      const word1 = cells[i + 1]! & 0xff_ff
      full[i] = cells[i]!
      full[i + 1] = word1
      if (word1 !== 0) {
        const top = cellTop(word1)
        this.maxTop = Math.max(this.maxTop, top)
        this.minLow = Math.min(this.minLow, top)
      }
      if (crowns[i + 1] !== 0) this.maxTop = Math.max(this.maxTop, cellTop(crowns[i + 1]!))
    }
    const { heights, shaded } = this
    heightsAround(full, undefined, heights)
    shadeTops(full, heights, shaded[0])
    heightsAround(full, crowns, heights)
    shadeTops(crowns, heights, shaded[1])
    for (let level = 1; level < FAR_LAND_LEVELS; level++) {
      const side = 16 >> (level - 1)
      const [finer, finerCrowns] = level === 1 ? shaded : [this.words[level - 1]!, this.crowns[level - 1]!]
      const words = this.words[level]!
      if (level < CROWN_LEVELS) {
        halveCells(finer, side, words)
        halveCells(finerCrowns, side, this.crowns[level]!)
        keepTrunks(finer, finerCrowns, side, words, this.crowns[level]!)
        liftCrowns(words, this.crowns[level]!)
      } else {
        mergeCrowns(finer, finerCrowns, this.merged)
        halveCells(this.merged, side, words)
      }
    }
  }
}
