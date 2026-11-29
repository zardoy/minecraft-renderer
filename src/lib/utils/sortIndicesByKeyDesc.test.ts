import { describe, expect, it } from 'vitest'
import { sortIndicesByKeyDesc } from './sortIndicesByKeyDesc'

describe('sortIndicesByKeyDesc', () => {
  it('matches the comparator sort, ties by index, for many sizes and key patterns', () => {
    let seed = 7
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff) / 0x7f_ff_ff_ff
    for (const count of [0, 1, 2, 3, 15, 16, 17, 33, 100, 1000, 5000]) {
      for (const pattern of ['random', 'ties', 'sorted', 'reversed']) {
        const keys = new Float64Array(count)
        for (let i = 0; i < count; i++) {
          keys[i] = pattern === 'random' ? rand() * 1000 : pattern === 'ties' ? Math.floor(rand() * 4) : pattern === 'sorted' ? count - i : i
        }
        const order = new Uint32Array(count + 5)
        for (let i = 0; i < count; i++) order[i] = i
        const expected = Array.from(order.subarray(0, count)).sort((a, b) => keys[b]! - keys[a]! || a - b)
        sortIndicesByKeyDesc(order, count, keys)
        expect(Array.from(order.subarray(0, count))).toEqual(expected)
      }
    }
  })
})
