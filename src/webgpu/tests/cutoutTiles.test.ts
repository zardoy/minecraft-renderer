import { describe, expect, it } from 'vitest'
import { findCutoutTiles, splitCutoutFaces } from '../cutoutTiles'

describe('findCutoutTiles', () => {
  it('marks tiles with a texel the shader would discard, not translucent ones', () => {
    const width = 48
    const rgba = new Uint8ClampedArray(width * 32 * 4).fill(255)
    const alpha = (x: number, y: number, a: number) => (rgba[(y * width + x) * 4 + 3] = a)
    alpha(17, 3, 0) // tile 1
    alpha(47, 31, 2) // tile 5
    alpha(5, 20, 120) // tile 3: translucent
    const tiles = findCutoutTiles(rgba, width, 32)
    expect([...tiles.slice(0, 7)]).toEqual([0, 1, 0, 0, 0, 1, 0])
  })
})

describe('splitCutoutFaces', () => {
  const tiles = new Uint8Array(4096)
  tiles[7] = 1
  /** word2 carries the tile below other fields. */
  const face = (id: number, tile: number) => [id, id + 100, tile | (0xab << 13), id + 200]
  const ids = (words: Uint32Array, count: number) => Array.from({ length: count }, (_, i) => words[i * 4])

  it('splits by tile and keeps the order', () => {
    const words = new Uint32Array([face(1, 3), face(2, 7), face(3, 4), face(4, 7)].flat())
    const split = splitCutoutFaces(words, 4, tiles)
    expect(ids(split.opaque, split.opaqueCount)).toEqual([1, 3])
    expect(ids(split.cutout, split.cutoutCount)).toEqual([2, 4])
    expect([...split.cutout.slice(4, 8)]).toEqual(face(4, 7).map(v => v >>> 0))
  })

  it('passes sections of one kind through without copying', () => {
    const opaque = new Uint32Array(face(1, 3))
    expect(splitCutoutFaces(opaque, 1, tiles)).toMatchObject({ opaqueCount: 1, cutoutCount: 0 })
    expect(splitCutoutFaces(opaque, 1, tiles).opaque).toBe(opaque)
    const cutout = new Uint32Array(face(1, 7))
    expect(splitCutoutFaces(cutout, 1, tiles).cutout).toBe(cutout)
  })
})
