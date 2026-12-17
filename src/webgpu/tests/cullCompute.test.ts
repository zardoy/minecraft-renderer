import { describe, expect, it } from 'vitest'
import { createChunkIndex, DRAW_CHUNK_INDICES, DRAW_CHUNK_QUADS } from '../cullCompute'

describe('createChunkIndex', () => {
  it('is 32-bit, so three.js uploads it unchanged (it rewrites 0xFFFF in 16-bit indices to the primitive-restart value)', () => {
    const index = createChunkIndex()
    expect(index.array).toBeInstanceOf(Uint32Array)
    expect(index.count).toBe(DRAW_CHUNK_INDICES)
    let max = 0
    for (const value of index.array) max = Math.max(max, value)
    // the last corner of the chunk is a real vertex, not a restart index
    expect(max).toBe(DRAW_CHUNK_QUADS * 4 - 1)
  })

  it('draws every quad as [0,1,2, 2,1,3] over its own 4 corners, the last one included', () => {
    const indices = createChunkIndex().array
    for (const q of [0, 1, DRAW_CHUNK_QUADS - 1]) {
      expect(Array.from(indices.subarray(q * 6, q * 6 + 6))).toEqual([0, 1, 2, 2, 1, 3].map(c => q * 4 + c))
    }
  })
})
