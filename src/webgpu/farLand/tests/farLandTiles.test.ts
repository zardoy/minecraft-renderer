import { describe, expect, it } from 'vitest'
import { LAND_DIRECTIONS } from '../landDirections'

import { cellTop, COLUMN_WORDS, FAR_LAND_LEVELS, packCell, TOP_BIAS } from '../farLandCells'
import {
  Beyond,
  FarLandTiles,
  MAX_REACH,
  MAX_TILES,
  RING_TILES,
  TILE_CELLS,
  TILE_RECORD,
  TILES_PER_LEVEL,
  TOTAL_CELLS,
  TOTAL_CROWNS,
  VOID_WALL,
  fineDistance
} from '../farLandTiles'

/** Every chunk has its own height, so a cell tells which chunk it belongs to. */
const heightOf = (cx: number, cz: number): number => ((cx * 7 + cz * 131) & 1023) + 1
const column = (cx: number, cz: number): Uint32Array => {
  const cells = new Uint32Array(COLUMN_WORDS)
  const cell = packCell(1, 2, 3, 0, 15, heightOf(cx, cz))
  for (let i = 0; i < 256; i++) cells.set(cell, i * 2)
  return cells
}

function setup() {
  const gpu = new Uint32Array(TOTAL_CELLS * 2)
  const buffer = (size: number, target?: Uint32Array) => ({
    write(start: number, words: Uint32Array, count: number) {
      if (start < 0 || start + count > size) throw new Error('outside of the buffer')
      target?.set(words.subarray(0, count * 2), start * 2)
    }
  })
  const tiles = new FarLandTiles(buffer(TOTAL_CELLS, gpu), buffer(TOTAL_CROWNS))
  const list = () =>
    Array.from({ length: tiles.count }, (_, i) => {
      const [tx, tz, level, top, mask, edges] = tiles.records.subarray(i * TILE_RECORD) as unknown as number[]
      return { tx: tx!, tz: tz!, level: level!, top: top!, mask: mask!, edges: edges! }
    })
  /** How often every chunk is drawn, checked against the cells in the buffer. */
  const drawnChunks = () => {
    const drawn = new Map<string, number>()
    for (const { tx, tz, level, mask } of list()) {
      const side = 1 << level
      for (let i = 0; i < side * side; i++) {
        if (!((mask >> i) & 1)) continue
        const cx = tx * side + (i % side)
        const cz = tz * side + (i >> level)
        drawn.set(`${cx},${cz}`, (drawn.get(`${cx},${cz}`) ?? 0) + 1)
        const slot = level * TILES_PER_LEVEL + (tz & (RING_TILES - 1)) * RING_TILES + (tx & (RING_TILES - 1))
        const cellsPerChunk = TILE_CELLS / (side * side)
        for (const cell of [0, cellsPerChunk - 1]) {
          const top = cellTop(gpu[(slot * TILE_CELLS + i * cellsPerChunk + cell) * 2 + 1]!)
          if (top !== heightOf(cx, cz)) throw new Error(`chunk ${cx},${cz} at level ${level} shows the cells of another one`)
        }
      }
    }
    return drawn
  }
  /** Answers like a source that knows all chunks (or those `known` says). */
  const load = (known: (cx: number, cz: number) => boolean = () => true): number => {
    let asked = 0
    for (;;) {
      const wanted = tiles.takeWanted(500)
      if (wanted.length === 0) return asked
      asked += wanted.length / 2
      for (let i = 0; i < wanted.length; i += 2)
        if (known(wanted[i]!, wanted[i + 1]!)) tiles.addColumn(wanted[i]!, wanted[i + 1]!, column(wanted[i]!, wanted[i + 1]!))
    }
  }
  return { tiles, list, drawnChunks, load }
}

const distanceTo = (cx: number, cz: number, x: number, z: number): number =>
  Math.hypot(Math.max(cx * 16 - x, x - cx * 16 - 16, 0), Math.max(cz * 16 - z, z - cz * 16 - 16, 0))

describe('FarLandTiles', () => {
  it('draws every chunk in reach exactly once, wherever the camera is', () => {
    const { tiles, drawnChunks, load } = setup()
    // small steps, a jump, negative coordinates, far out
    for (const [x, z] of [
      [8, 8],
      [25, 8],
      [70, -40],
      [-3000.5, 1234],
      [-3040, 1250],
      [29_999_900, -29_999_900]
    ] as const) {
      tiles.moveTo(x, z, MAX_REACH)
      load()
      tiles.select()
      const drawn = drawnChunks()
      expect(Math.max(...drawn.values())).toBe(1)
      const cameraCx = Math.floor(x / 16)
      const cameraCz = Math.floor(z / 16)
      for (let dz = -62; dz <= 62; dz++) {
        for (let dx = -62; dx <= 62; dx++) {
          if (distanceTo(cameraCx + dx, cameraCz + dz, x, z) < MAX_REACH) expect(drawn.has(`${cameraCx + dx},${cameraCz + dz}`)).toBe(true)
        }
      }
      expect(tiles.completeUntil).toBe(MAX_REACH)
    }
  })

  it('is finer near the camera', () => {
    const { tiles, list, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    load()
    tiles.select()
    const levelAt = (cx: number) => list().find(({ tx, tz, level }) => tx === cx >> level && tz === 0)!.level
    expect([0, 10, 14, 20, 28, 36, 60].map(levelAt)).toEqual([0, 0, 0, 1, 1, 2, 2])
  })

  it('is as fine as the picture can show: far fewer tiles on a small screen, the same chunks', () => {
    const { tiles, list, drawnChunks } = setup()
    tiles.moveTo(8, 8, 512)
    for (let cz = -36; cz < 36; cz++) for (let cx = -36; cx < 36; cx++) tiles.addColumn(cx, cz, column(cx, cz))
    tiles.select()
    const [all, chunks] = [list().length, drawnChunks()]
    expect(tiles.moveTo(8, 8, 512, 64)).toBe(true)
    tiles.select()
    expect(list().length).toBeLessThan(all / 3)
    expect([...drawnChunks().values()].every(times => times === 1)).toBe(true)
    // whole coarse tiles stick out over the edge a bit more
    for (const chunk of chunks.keys()) expect(drawnChunks().has(chunk)).toBe(true)
    for (const { tx, tz, level } of list()) {
      const size = 16 << level
      const distance = Math.hypot(tx * size + size / 2 - 8, tz * size + size / 2 - 8)
      const corner = size * Math.SQRT1_2
      // never coarser than it has to be, and at most the rest of the coarser tile finer
      if (level > 0) expect(distance + corner).toBeGreaterThan(64 << (level - 1))
      if (level < 2) expect(distance).toBeLessThan((64 << level) + 3 * corner)
    }
    expect(tiles.moveTo(8, 8, 512, 64)).toBe(false)
  })

  it('takes the picture for how fine that is', () => {
    expect(fineDistance(1080, 75, 4.5)).toBeGreaterThan(fineDistance(786, 75, 4.5))
    expect(fineDistance(786, 30, 4.5)).toBeGreaterThan(fineDistance(786, 75, 4.5))
    expect(fineDistance(1080, 75, 8)).toBeLessThan(fineDistance(1080, 75, 4.5))
    // never blocks of four next to the player
    expect(fineDistance(100, 110, 4.5)).toBe(48)
  })

  it('never picks more tiles than there is room for', () => {
    const { tiles, load } = setup()
    let most = 0
    for (let step = 0; step < 24; step++) {
      tiles.moveTo(step * 5.3, step * 3.1, MAX_REACH)
      load()
      tiles.select()
      most = Math.max(most, tiles.count)
    }
    expect(most).toBeLessThanOrEqual(MAX_TILES)
    expect(most).toBeGreaterThan(MAX_TILES * 0.7)
  })

  it('leaves out the chunks that are really there, and shows them again at once', () => {
    const { tiles, drawnChunks, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    load()
    for (let cz = -20; cz <= 20; cz++) for (let cx = -20; cx <= 20; cx++) tiles.setCovered(cx, cz, true)
    tiles.select()
    let drawn = drawnChunks()
    expect(drawn.has('20,20')).toBe(false)
    expect(drawn.has('21,20')).toBe(true)
    tiles.setCovered(20, 3, false)
    expect(tiles.outdated).toBe(true)
    tiles.select()
    drawn = drawnChunks()
    expect(drawn.get('20,3')).toBe(1)
    expect(drawn.has('20,4')).toBe(false)
  })

  it('remembers what is covered outside of the kept square', () => {
    const { tiles, drawnChunks, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    // the chunks of the new place arrive before the camera does
    tiles.setCovered(1000, 1000, true)
    tiles.moveTo(16_008, 16_008, MAX_REACH)
    load()
    tiles.select()
    expect(drawnChunks().has('1000,1000')).toBe(false)
    expect(drawnChunks().has('1001,1000')).toBe(true)
  })

  it('shows coarser land where the finer one is still missing', () => {
    const { tiles, list, drawnChunks, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    load()
    // four chunks further the nearer ones are asked for again, for their finer levels
    tiles.moveTo(8 + 64, 8, MAX_REACH)
    tiles.select()
    expect(distanceTo(17, 0, 72, 8)).toBeLessThan(16 * 16)
    expect(drawnChunks().get('17,0')).toBe(1)
    expect(list().find(({ tx, tz, level }) => tx === 17 >> level && tz === 0)!.level).toBe(1)
    load()
    tiles.select()
    expect(list().find(({ tx, tz, level }) => tx === 17 >> level && tz === 0)!.level).toBe(0)
  })

  it('asks for each chunk once, nearest first, and again after it was out of range', () => {
    const { tiles } = setup()
    tiles.moveTo(8, 8, 200)
    const first = [...tiles.takeWanted(3)]
    expect(first.slice(0, 2)).toEqual([0, 0])
    const seen = new Set<string>()
    for (;;) {
      const wanted = tiles.takeWanted(100)
      if (wanted.length === 0) break
      for (let i = 0; i < wanted.length; i += 2) {
        const key = `${wanted[i]},${wanted[i + 1]}`
        expect(seen.has(key)).toBe(false)
        seen.add(key)
      }
    }
    expect(tiles.takeWanted(100)).toHaveLength(0)
    tiles.moveTo(50_000, 8, 200)
    tiles.moveTo(8, 8, 200)
    expect([...tiles.takeWanted(3)]).toEqual(first)
  })

  it('asks for finer land next to the camera also while nothing else is asked for', () => {
    const { tiles } = setup()
    const add = (chunks: Int32Array) => {
      for (let i = 0; i < chunks.length; i += 2) tiles.addColumn(chunks[i]!, chunks[i + 1]!, column(chunks[i]!, chunks[i + 1]!))
    }
    tiles.moveTo(8, 8, MAX_REACH)
    // a new world: nothing is coarse, the real chunks come first
    expect(tiles.takeCoarse(8)).toHaveLength(0)
    add(tiles.takeWanted(100_000))
    expect(tiles.takeCoarse(8)).toHaveLength(0)

    // 30 chunks on there is only coarse land
    tiles.moveTo(8 + 30 * 16, 8, MAX_REACH)
    tiles.setCovered(30, 0, true)
    const first = tiles.takeCoarse(8)
    expect(first).toHaveLength(16)
    for (let i = 0; i < 16; i += 2) expect(Math.hypot(first[i]! - 30, first[i + 1]!)).toBeLessThan(2)
    expect([...first].join(' ')).not.toContain('30 0 ')
    // the next ones, not the same again
    const second = tiles.takeCoarse(8)
    expect(Math.hypot(second[0]! - 30, second[1]!)).toBeGreaterThan(1)
    add(first)
    tiles.select()
    const levelAt = (cx: number) =>
      tiles.records
        .subarray(0, tiles.count * TILE_RECORD)
        .findIndex((value, at) => at % TILE_RECORD === 0 && value === cx && tiles.records[at + 1] === 0 && tiles.records[at + 2] === 0)
    expect(levelAt(31)).toBeGreaterThanOrEqual(0)
  })

  it('knows up to where the land is complete', () => {
    const { tiles, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    load((cx, cz) => !(cx === 10 && cz === 0))
    tiles.select()
    expect(tiles.completeUntil).toBe(10 * 16 - 8)
    // the other directions do not mind: east is the first and the last one
    const near = [...tiles.completeIn.keys()].filter(direction => tiles.completeIn[direction]! < MAX_REACH)
    expect(near.length).toBeLessThanOrEqual(4)
    expect(near).toEqual(expect.arrayContaining([0, LAND_DIRECTIONS - 1]))
    // real blocks there are as good
    tiles.setCovered(10, 0, true)
    tiles.select()
    expect(tiles.completeUntil).toBe(MAX_REACH)
  })

  it('tells the walls what they stand against', () => {
    const { tiles, list, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    load((cx, cz) => !(cx === 5 && cz === 6))
    tiles.setCovered(5, 4, true)
    tiles.select()
    const beyond = (cx: number, cz: number, direction: number, along = 0) => {
      const { edges } = list().find(({ tx, tz, level }) => tx === cx >> level && tz === cz >> level)!
      return (edges >>> ((direction * 4 + along) * 2)) & 3
    }
    // +x, -x: same level; -z: covered, +z: not known
    expect([0, 1, 2, 3].map(direction => beyond(5, 5, direction))).toEqual([Beyond.same, Beyond.same, Beyond.open, Beyond.open])
    // the first coarser tile along x has finer land on the side of the camera
    const coarse = list()
      .filter(({ tz, level }) => level === 1 && tz === 0)
      .map(({ tx }) => tx)
      .filter(tx => tx > 0)
    const nearest = Math.min(...coarse)
    expect([0, 1].map(along => beyond(nearest * 2, 0, 1, along))).toEqual([Beyond.finer, Beyond.finer])
    expect(beyond(nearest * 2, 0, 0)).toBe(Beyond.same)
  })

  it('knows how far down the walls of a tile go', () => {
    const { tiles, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    load((cx, cz) => cx !== 9 || cz !== 0)
    tiles.select()
    const lowOf = (cx: number, cz: number) => {
      for (let i = 0; i < tiles.count; i++) {
        const [tx, tz, level, , , , low] = tiles.records.subarray(i * TILE_RECORD) as unknown as number[]
        if (level === 0 && tx === cx && tz === cz) return low!
      }
      throw new Error('not drawn')
    }
    // the lowest of the tile and what its four sides stand against
    const lowest = Math.min(heightOf(3, 3), heightOf(4, 3), heightOf(2, 3), heightOf(3, 4), heightOf(3, 2))
    expect(lowOf(3, 3)).toBe(lowest - VOID_WALL)
    // next to a chunk that is not known the wall goes all the way down
    expect(lowOf(8, 0)).toBe(-TOP_BIAS)
    tiles.setCovered(4, 3, true)
    tiles.select()
    expect(lowOf(3, 3)).toBe(-TOP_BIAS)
  })

  it('has nothing after another world was joined', () => {
    const { tiles, load } = setup()
    tiles.moveTo(8, 8, MAX_REACH)
    const all = load()
    tiles.clear()
    tiles.select()
    expect(tiles.count).toBe(0)
    expect(load()).toBe(all)
  })

  it('has as many levels as fit the chunk bits', () => {
    expect((1 << (FAR_LAND_LEVELS - 1)) ** 2).toBeLessThanOrEqual(16)
  })
})
