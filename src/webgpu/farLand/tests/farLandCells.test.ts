import { describe, expect, it } from 'vitest'

import { COLUMN_WORDS, ColumnLevels, cellTop, DROP_SHIFT, halveCells, packCell, WATER_BIT } from '../farLandCells'

const grid = (...cells: Array<[number, number]>): Uint32Array => Uint32Array.from(cells.flat())

function halved(...cells: Array<[number, number]>) {
  const out = new Uint32Array(2)
  halveCells(grid(...cells), 2, out)
  const [word0, word1] = out as unknown as [number, number]
  return {
    color: [word0 & 0xff, (word0 >>> 8) & 0xff, (word0 >>> 16) & 0xff],
    light: [(word0 >>> 24) & 0xf, word0 >>> 28],
    top: cellTop(word1),
    low: cellTop(word1) - (word1 >>> DROP_SHIFT),
    water: ((word1 >>> WATER_BIT) & 1) === 1,
    word1
  }
}

describe('far land cells', () => {
  it('averages four cells and remembers the lowest', () => {
    const cell = halved(packCell(10, 20, 30, 0, 15, 60), packCell(20, 20, 30, 0, 15, 64), packCell(30, 20, 30, 0, 15, 64), packCell(40, 20, 30, 4, 11, 68))
    expect(cell).toMatchObject({ color: [25, 20, 30], light: [1, 14], top: 64, low: 60, water: false })
  })

  it('does not mix water into land', () => {
    const land = packCell(200, 0, 0, 0, 15, 70)
    const water = packCell(0, 0, 200, 0, 15, 63, true)
    expect(halved(land, land, land, water)).toMatchObject({ color: [200, 0, 0], top: 70, low: 63, water: false })
    expect(halved(land, water, water, water)).toMatchObject({ color: [0, 0, 200], top: 63, low: 63, water: true })
  })

  it('keeps void void', () => {
    const land = packCell(1, 1, 1, 0, 15, 70)
    expect(halved(land, [0, 0], [0, 0], [0, 0]).word1).toBe(0)
    expect(halved(land, land, [0, 0], [0, 0])).toMatchObject({ top: 70, low: 70 })
  })

  it('works below zero and at the limits of a world', () => {
    expect(cellTop(packCell(0, 0, 0, 0, 0, -64)[1])).toBe(-64)
    expect(cellTop(packCell(0, 0, 0, 0, 0, 2032)[1])).toBe(2032)
    expect(packCell(255, 255, 255, 15, 15, 0)[0]).toBe(0xff_ff_ff_ff)
  })

  it('gives every level its cells and the highest top', () => {
    const cells = new Uint32Array(COLUMN_WORDS)
    for (let i = 0; i < 256; i++) cells.set(packCell(i, 0, 0, 0, 15, 64 + (i === 37 ? 20 : 0)), i * 2)
    const levels = new ColumnLevels()
    levels.fill(cells)
    expect(levels.words.map(words => words.length / 2)).toEqual([256, 64, 16])
    expect(levels.maxTop).toBe(84)
    expect(levels.words[0]).toEqual(cells)
    // x 1, z 0 of the second level: cells 2, 3, 18, 19
    expect(levels.words[1]![2]! & 0xff).toBe(Math.round((2 + 3 + 18 + 19) / 4))
  })
})
