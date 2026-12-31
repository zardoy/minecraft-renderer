/** Finds the picked tiles of far land that can be seen, on the CPU: a few hundred boxes take no time here, a workgroup each does on a phone. */

import { TILE_RECORD } from './farLandTiles'

export type LandView = {
  /** Six planes (x, y, z, constant) around what is in sight, relative to the eye. */
  planes: ArrayLike<number>
  /** The eye in blocks. A pair, so that far from 0 0 nothing is rounded: the section it is in, and the place in it. */
  section: { x: number; y: number; z: number }
  inSection: { x: number; y: number; z: number }
  worldMinY: number
  /** Blocks sideways from the eye behind which there is only fog. */
  fogFar: number
}

/** Copies the records of the tiles in sight to `seen` and returns how many there are. Only those with cells of one block, or only the others. */
export function tilesInSight(records: Int32Array, count: number, seen: Int32Array, view: LandView, ofOneBlock: boolean): number {
  const { planes, section, inSection, worldMinY, fogFar } = view
  const eyeY = section.y * 16 + inSection.y
  let seenCount = 0
  for (let tile = 0; tile < count; tile++) {
    const at = tile * TILE_RECORD
    if ((records[at + 2] === 0) !== ofOneBlock) continue
    const size = 16 << records[at + 2]!
    const minX = records[at]! * size - section.x * 16 - inSection.x
    const minZ = records[at + 1]! * size - section.z * 16 - inSection.z
    const maxX = minX + size
    const maxZ = minZ + size
    const minY = Math.max(worldMinY, records[at + 6]!) - eyeY
    const maxY = records[at + 3]! - eyeY
    if (Math.hypot(Math.max(minX, -maxX, 0), Math.max(minZ, -maxZ, 0)) > fogFar) continue
    let isInSight = true
    for (let plane = 0; plane < 24 && isInSight; plane += 4) {
      const x = planes[plane]!
      const y = planes[plane + 1]!
      const z = planes[plane + 2]!
      // the corner of the box farthest on the inner side
      const inside = x * (x >= 0 ? maxX : minX) + y * (y >= 0 ? maxY : minY) + z * (z >= 0 ? maxZ : minZ) + planes[plane + 3]!
      isInSight = inside >= 0
    }
    if (!isInSight) continue
    for (let part = 0; part < TILE_RECORD; part++) seen[seenCount * TILE_RECORD + part] = records[at + part]!
    seenCount++
  }
  return seenCount
}
