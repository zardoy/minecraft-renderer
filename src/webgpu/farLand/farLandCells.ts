/**
 * The data of the far land: one cell per block column, and the coarser copies for farther away.
 *
 * A column of 16x16 cells comes from the source as two words per cell, at `(x + z * 16) * 2`:
 *
 *   word 0: r | g << 8 | b << 16 | light << 24   (colour as displayed, already tinted; light: block low half, sky high half)
 *   word 1: (top + 4096) | flags << 13           (top: y of the highest block + 1; flag bit 0: water)
 *
 * Both words 0: there is no block in this column (void). On the GPU the free upper half of word 1 holds how far the lowest part of a
 * cell is below its top, which is 0 for single blocks: next to a finer level a wall has to reach down to there.
 */

/** 1, 2 and 4 blocks per cell. */
export const FAR_LAND_LEVELS = 3
export const WORDS_PER_CELL = 2
/** Words of a 16x16 column as the source gives it. */
export const COLUMN_WORDS = 16 * 16 * WORDS_PER_CELL

export const TOP_BIAS = 4096
export const TOP_MASK = 0x1f_ff
export const WATER_BIT = 13
export const DROP_SHIFT = 16

export const cellTop = (word1: number): number => (word1 & TOP_MASK) - TOP_BIAS
const isWater = (word1: number): boolean => ((word1 >>> WATER_BIT) & 1) === 1
const cellLow = (word1: number): number => cellTop(word1) - (word1 >>> DROP_SHIFT)

export function packCell(r: number, g: number, b: number, blockLight: number, skyLight: number, top: number, water = false, low = top): [number, number] {
  const word0 = (r | (g << 8) | (b << 16) | (blockLight << 24) | (skyLight << 28)) >>> 0
  const word1 = ((top + TOP_BIAS) | (water ? 1 << WATER_BIT : 0) | ((top - low) << DROP_SHIFT)) >>> 0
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
        n++
      }
      const mean = (sum: number) => Math.round(sum / n)
      const cell = packCell(mean(r), mean(g), mean(b), mean(blockLight), mean(skyLight), mean(top), water, low)
      out[target] = cell[0]
      out[target + 1] = cell[1]
    }
  }
}

/** The cells of one chunk for every level; reused for the next one. */
export class ColumnLevels {
  readonly words = Array.from({ length: FAR_LAND_LEVELS }, (_, level) => new Uint32Array((16 >> level) ** 2 * WORDS_PER_CELL))
  maxTop = 0
  /** Of all cells with land, the lowest height in them. */
  minLow = 0

  fill(cells: Uint32Array): void {
    if (cells.length !== COLUMN_WORDS) throw new Error(`far land: a column has ${COLUMN_WORDS} words, got ${cells.length}`)
    const [full] = this.words as [Uint32Array]
    this.maxTop = -TOP_BIAS
    this.minLow = TOP_BIAS
    for (let i = 0; i < COLUMN_WORDS; i += WORDS_PER_CELL) {
      // the upper half is ours
      const word1 = cells[i + 1]! & 0xff_ff
      full[i] = cells[i]!
      full[i + 1] = word1
      if (word1 !== 0) {
        const top = cellTop(word1)
        this.maxTop = Math.max(this.maxTop, top)
        this.minLow = Math.min(this.minLow, top - (word1 >>> DROP_SHIFT))
      }
    }
    for (let level = 1; level < FAR_LAND_LEVELS; level++) halveCells(this.words[level - 1]!, 16 >> (level - 1), this.words[level]!)
  }
}
