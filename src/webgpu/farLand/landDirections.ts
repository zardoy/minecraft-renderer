/**
 * Directions around the camera, each of them with its own distance up to which the land is complete: on a server only the land one has been
 * to is known, which can be a lot to one side and nothing to the other.
 *
 * Direction 0 begins at +x, a quarter of all further is +z.
 */

export const LAND_DIRECTIONS = 64

const TURN = Math.PI * 2

/**
 * Which directions a chunk is in, seen from anywhere in the camera's chunk: the first one and how many. `dx`, `dz`: chunks from the
 * camera's one.
 */
export function directionsOf(dx: number, dz: number): [first: number, count: number] {
  if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1) return [0, LAND_DIRECTIONS]
  const middle = Math.atan2(dz, dx)
  let least = 0
  let most = 0
  for (const x of [dx - 1, dx + 1]) {
    for (const z of [dz - 1, dz + 1]) {
      const angle = Math.atan2(z, x) - middle
      const turned = angle - TURN * Math.round(angle / TURN)
      least = Math.min(least, turned)
      most = Math.max(most, turned)
    }
  }
  const first = Math.floor(((middle + least) / TURN) * LAND_DIRECTIONS)
  const last = Math.floor(((middle + most) / TURN) * LAND_DIRECTIONS)
  return [(first + LAND_DIRECTIONS) % LAND_DIRECTIONS, last - first + 1]
}

/** The least of a direction and the ones next to it: between their middles the fog is mixed, and must not be farther than the land there. */
export const leastAround = (distances: Float32Array, direction: number): number =>
  Math.min(distances[(direction + LAND_DIRECTIONS - 1) % LAND_DIRECTIONS]!, distances[direction]!, distances[(direction + 1) % LAND_DIRECTIONS]!)
