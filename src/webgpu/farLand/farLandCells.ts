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
    const top = cellTop(word1)
    cells[target * WORDS_PER_CELL] = meanOfWords(cells[target * WORDS_PER_CELL]!, source[at]!)
    cells[target * WORDS_PER_CELL + 1] = ((word1 & 0xff_ff) | (Math.max(top - low, 0) << DROP_SHIFT)) >>> 0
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

/** The cells of one chunk for every level; reused for the next one. */
export class ColumnLevels {
  readonly words = Array.from({ length: FAR_LAND_LEVELS }, (_, level) => new Uint32Array((16 >> level) ** 2 * WORDS_PER_CELL))
  readonly crowns = this.words.slice(0, CROWN_LEVELS).map(words => new Uint32Array(words.length))
  private readonly merged = new Uint32Array(this.crowns.at(-1)!.length)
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
    for (let level = 1; level < FAR_LAND_LEVELS; level++) {
      const side = 16 >> (level - 1)
      const [finer, finerCrowns, words] = [this.words[level - 1]!, this.crowns[level - 1]!, this.words[level]!]
      if (level < CROWN_LEVELS) {
        halveCells(finer, side, words)
        halveCells(finerCrowns, side, this.crowns[level]!)
        keepTrunks(finer, finerCrowns, side, words, this.crowns[level]!)
      } else {
        mergeCrowns(finer, finerCrowns, this.merged)
        halveCells(this.merged, side, words)
      }
    }
  }
}
