import { expect, test } from 'vitest'
import { landAtOnce } from '../landPace'

test('a new world gets its chunks before any land', () => {
  expect(landAtOnce({ chunks: 121, shown: 0, quietMs: 60_000 })).toBe(0)
  expect(landAtOnce({ chunks: 121, shown: 60, quietMs: 40 })).toBe(0)
  expect(landAtOnce({ chunks: 121, shown: 121, quietMs: 0 })).toBeGreaterThan(64)
})

test('while moving, with the front rows missing, land still comes', () => {
  expect(landAtOnce({ chunks: 289, shown: 289 - 3 * 17, quietMs: 40 })).toBe(1)
  // after a teleport
  expect(landAtOnce({ chunks: 289, shown: 20, quietMs: 40 })).toBe(0)
})

test('land comes on a server that never sends all chunks', () => {
  expect(landAtOnce({ chunks: 441, shown: 169, quietMs: 500 })).toBe(0)
  expect(landAtOnce({ chunks: 441, shown: 169, quietMs: 3500 })).toBeGreaterThan(64)
})
