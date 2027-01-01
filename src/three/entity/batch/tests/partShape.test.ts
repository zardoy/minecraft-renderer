import * as THREE from 'three'
import { expect, test } from 'vitest'
import { atlasUvs } from '../partShape'
import { Ranges } from '../ranges'

const place = { x: 100, y: 200, width: 64, height: 32 }

const uvsOf = (corners: Array<[number, number]>, change: Partial<THREE.Texture> = {}) => {
  const map = Object.assign(new THREE.Texture(), { flipY: false, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping }, change)
  const result = atlasUvs(new THREE.Float32BufferAttribute(corners.flat(), 2), [0, 1, 2], map, place)
  return result && [...result].map(value => Math.round(value * 100) / 100)
}

test('puts pictures at their place in the atlas', () => {
  const corners: Array<[number, number]> = [
    [0, 0],
    [1, 0],
    [1, 1]
  ]
  expect(uvsOf(corners)).toEqual([100, 200, 164, 200, 164, 232])
  expect(uvsOf(corners, { flipY: true })).toEqual([100, 232, 164, 232, 164, 200])
  const moved = corners.map(([u, v]) => [u + 1, v - 1] as [number, number])
  expect(uvsOf(moved)).toEqual([100, 200, 164, 200, 164, 232])
  expect(uvsOf(moved, { wrapS: THREE.MirroredRepeatWrapping })).toEqual([164, 200, 100, 200, 100, 232])
  expect(uvsOf(moved, { wrapS: THREE.ClampToEdgeWrapping })).toBeUndefined()
  expect(uvsOf(corners, { repeat: new THREE.Vector2(0.5, 1), offset: new THREE.Vector2(0.25, 0) })).toEqual([116, 200, 148, 200, 148, 232])
  // more than one copy of the picture on a triangle
  expect(uvsOf(corners, { repeat: new THREE.Vector2(2, 1) })).toBeUndefined()
})

test('gives the room of what is gone to the next one of the same size', () => {
  const ranges = new Ranges(10)
  expect([ranges.take(4), ranges.take(4), ranges.take(4)]).toEqual([0, 4, undefined])
  ranges.giveBack(0, 4)
  expect([ranges.take(3), ranges.take(4)]).toEqual([undefined, 0])
  ranges.giveBack(0, 4)
  ranges.giveBack(4, 4)
  expect(ranges.end).toBe(0)
  expect(ranges.take(10)).toBe(0)
})
