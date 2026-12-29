import { describe, expect, it } from 'vitest'

import { directionsOf, LAND_DIRECTIONS, leastAround } from '../landDirections'

const directionOf = (x: number, z: number) => Math.floor((Math.atan2(z, x) / (Math.PI * 2) + 1) * LAND_DIRECTIONS) % LAND_DIRECTIONS

describe('directions of the land', () => {
  it('a chunk is in every direction in which any point of it can be seen from any point of the camera chunk', () => {
    const corners = [0, 0.5, 0.999]
    for (let dx = -9; dx <= 9; dx++) {
      for (let dz = -9; dz <= 9; dz++) {
        const [first, count] = directionsOf(dx, dz)
        const isIn = (direction: number) => (direction - first + LAND_DIRECTIONS) % LAND_DIRECTIONS < count
        for (const fromX of corners)
          for (const fromZ of corners)
            for (const x of corners) for (const z of corners) expect([dx, dz, isIn(directionOf(dx + x - fromX, dz + z - fromZ))]).toEqual([dx, dz, true])
      }
    }
  })

  it('far chunks are only in a few', () => {
    expect(directionsOf(0, 1)).toEqual([0, LAND_DIRECTIONS])
    for (const [dx, dz] of [
      [40, 0],
      [-40, 0],
      [-30, -30],
      [0, 60]
    ] as const)
      expect(directionsOf(dx, dz)[1]).toBeLessThanOrEqual(3)
  })

  it('the neighbours of the first direction are the second and the last one', () => {
    const distances = new Float32Array(LAND_DIRECTIONS).fill(500)
    distances[LAND_DIRECTIONS - 1] = 100
    expect([0, 1, LAND_DIRECTIONS - 1, LAND_DIRECTIONS - 2, 5].map(direction => leastAround(distances, direction))).toEqual([100, 500, 100, 100, 500])
  })
})
