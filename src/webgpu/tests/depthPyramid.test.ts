import { describe, expect, it } from 'vitest'
import { PYRAMID_LENGTH, PYRAMID_SIZE, pyramidLayout, pyramidLevelStart } from '../depthPyramid'

describe('pyramidLayout', () => {
  it('covers every pixel and halves down to one value', () => {
    const { tile, levels } = pyramidLayout(2000, 1204)
    expect(tile).toBe(8)
    expect(levels[0]).toEqual([250, 151])
    expect(levels.at(-1)).toEqual([1, 1])
    for (const [i, [w, h]] of levels.entries()) {
      if (i > 0) expect([w, h]).toEqual([Math.ceil(levels[i - 1]![0] / 2), Math.ceil(levels[i - 1]![1] / 2)])
    }
  })

  it.each([
    [1, 1],
    [390, 844],
    [2556, 1179],
    [8160, 8000],
    [16_384, 600]
  ])('fits the buffer at %i x %i', (width, height) => {
    const { tile, levels } = pyramidLayout(width, height)
    expect(levels[0]![0] * tile).toBeGreaterThanOrEqual(width)
    expect(levels[0]![1] * tile).toBeGreaterThanOrEqual(height)
    for (const [level, [w, h]] of levels.entries()) {
      const side = PYRAMID_SIZE >> level
      expect(Math.max(w, h)).toBeLessThanOrEqual(side)
      expect(pyramidLevelStart(level) + side * side).toBeLessThanOrEqual(PYRAMID_LENGTH)
      // the levels do not overlap
      expect(pyramidLevelStart(level + 1)).toBe(pyramidLevelStart(level) + side * side)
    }
  })
})
