import { describe, expect, it } from 'vitest'

import { COLUMN_WORDS, ColumnLevels, cellTop, DROP_SHIFT, halveCells, packCell, SOIL_BIT, WATER_BIT } from '../farLandCells'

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

  it('has soil where most of it has', () => {
    const [soil, sand] = [true, false].map(hasSoil => packCell(1, 1, 1, 0, 15, 70, false, 70, hasSoil)) as [[number, number], [number, number]]
    const soilOf = ({ word1 }: { word1: number }) => (word1 >>> SOIL_BIT) & 1
    expect(soilOf(halved(soil, soil, soil, sand))).toBe(1)
    expect(soilOf(halved(soil, sand, sand, sand))).toBe(0)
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
    expect(levels.words[0]).toEqual(cells.subarray(0, 512))
    // x 1, z 0 of the second level: cells 2, 3, 18, 19
    expect(levels.words[1]![2]! & 0xff).toBe(Math.round((2 + 3 + 18 + 19) / 4))
  })

  it('has trees that stand on trunks up to the second level and are solid in the last one', () => {
    const cells = new Uint32Array(COLUMN_WORDS)
    const [grass, wood, leaves] = [packCell(0, 200, 0, 0, 12, 64), packCell(100, 50, 0, 0, 12, 68), packCell(0, 90, 0, 0, 15, 72, false, 67)]
    for (let i = 0; i < 256; i++) cells.set(grass, i * 2)
    // the tree covers x 0..3, z 0..3; its trunk is at 1, 1 and ends in the crown
    for (let i = 0; i < 16; i++) cells.set(leaves, 512 + ((i & 3) + (i >> 2) * 16) * 2)
    cells.set(wood, (1 + 16) * 2)
    const levels = new ColumnLevels()
    levels.fill(cells)
    const at = (words: Uint32Array, place: number) => {
      const [word0, word1] = words.subarray(place * 2) as unknown as [number, number]
      return { red: word0 & 255, green: (word0 >> 8) & 255, top: cellTop(word1), low: cellTop(word1) - (word1 >>> DROP_SHIFT) }
    }
    expect([levels.maxTop, levels.minLow]).toEqual([72, 64])
    expect(levels.crowns[0]).toEqual(cells.subarray(512))
    // halfway between the wood and the mean of what is there: three times grass, darker next to the trunk, one time wood
    // it ends where the crown begins: walls of both in the same place would flicker
    expect(at(levels.words[1]!, 0)).toEqual({ red: 62, green: 99, top: 67, low: 64 })
    expect(at(levels.words[1]!, 2)).toEqual({ red: 0, green: 200, top: 64, low: 64 })
    expect([0, 1, 8, 9].map(place => at(levels.crowns[1]!, place))).toEqual(Array(4).fill({ red: 0, green: 90, top: 72, low: 67 }))
    expect(levels.crowns[1]![2 * 2 + 1]).toBe(0)
    expect(levels.crowns).toHaveLength(2)
    expect(at(levels.words[2]!, 0)).toEqual({ red: 0, green: 90, top: 72, low: 64 })
    expect(at(levels.words[2]!, 1)).toEqual({ red: 0, green: 200, top: 64, low: 64 })
  })

  it('has the shade of the corners of single blocks in coarser cells', () => {
    const coarse = (heightAt: (x: number, z: number) => number, isWater = false) => {
      const cells = new Uint32Array(COLUMN_WORDS)
      for (let i = 0; i < 256; i++) cells.set(packCell(200, 200, 200, 3, 15, heightAt(i & 15, i >> 4), isWater), i * 2)
      const levels = new ColumnLevels()
      levels.fill(cells)
      expect(levels.words[0]).toEqual(cells.subarray(0, 512))
      for (const words of levels.words) expect(words[0]! >>> 24).toBe(0xf3)
      return levels.words.slice(1).map(words => [...new Set(words.filter((_, i) => i % 2 === 0).map(word0 => word0 & 255))])
    }
    expect(coarse(() => 70)).toEqual([[200], [200]])
    // stairs: the two corners at the next step are darker, also at the edge of the chunk
    expect(coarse(x => 70 + x)).toEqual([[160], [160]])
    expect(coarse((_, z) => 70 - z)).toEqual([[160], [160]])
    expect(coarse((x, z) => 70 + x - z)).toHaveLength(2)
    expect(coarse(x => 70 + x, true)).toEqual([[200], [200]])
  })

  it('has no ground inside of crowns, also not where the averages of a steep slope are', () => {
    const cells = new Uint32Array(COLUMN_WORDS)
    let seed = 7
    const random = (below: number) => (seed = (seed * 48271) % 0x7f_ff_ff_ff) % below
    for (let i = 0; i < 256; i++) {
      const ground = 60 + random(12)
      cells.set(packCell(0, 200, 0, 0, 15, ground), i * 2)
      const low = ground + random(4)
      if (random(3) > 0) cells.set(packCell(0, 90, 0, 0, 15, low + 1 + random(6), false, low), 512 + i * 2)
    }
    const levels = new ColumnLevels()
    levels.fill(cells)
    const [ground, crowns] = [levels.words[1]!, levels.crowns[1]!]
    let trees = 0
    for (let word = 1; word < crowns.length; word += 2) {
      if (crowns[word] === 0) continue
      trees++
      const low = cellTop(crowns[word]!) - (crowns[word]! >>> DROP_SHIFT)
      expect(cellTop(ground[word]!)).toBeLessThanOrEqual(low)
      expect(cellTop(crowns[word]!)).toBeGreaterThan(low)
    }
    expect(trees).toBeGreaterThan(30)
  })
})
