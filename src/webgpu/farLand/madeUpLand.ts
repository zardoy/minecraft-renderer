/** Made-up hills, lakes, trees and lit villages, to look at the far land without a world that has any (`FarLandLayer.showMadeUpLand`). */

import { COLUMN_WORDS, packCell } from './farLandCells'
import type { FarLandLayer, FarLandSource } from './farLandLayer'

const SEA = 63

/** 0..1, the same for the same place. */
const random = (x: number, z: number): number => {
  let h = Math.imul(x, 374_761_393) ^ Math.imul(z, 668_265_263)
  h = Math.imul(h ^ (h >>> 13), 1_274_126_177)
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32
}

const smooth = (t: number): number => t * t * (3 - 2 * t)

const noise = (x: number, z: number): number => {
  const x0 = Math.floor(x)
  const z0 = Math.floor(z)
  const u = smooth(x - x0)
  const v = smooth(z - z0)
  const near = random(x0, z0) * (1 - u) + random(x0 + 1, z0) * u
  const far = random(x0, z0 + 1) * (1 - u) + random(x0 + 1, z0 + 1) * u
  return near * (1 - v) + far * v
}

const groundAt = (x: number, z: number): number => Math.floor(40 + noise(x / 220, z / 220) ** 2 * 120 + noise(x / 60, z / 60) * 22 + noise(x / 14, z / 14) * 5)

/** The highest thing at this place: water, a tree, a lamp or the ground. */
export function madeUpCell(x: number, z: number): [number, number] {
  const ground = groundAt(x, z)
  if (ground < SEA) return packCell(52, 92, 190, 0, 15, SEA, true)
  const shade = 0.92 + random(x, z) * 0.12
  const color = (r: number, g: number, b: number): [number, number, number] => [r * shade, g * shade, b * shade].map(Math.floor) as [number, number, number]
  const forest = noise(x / 90 + 50, z / 90)
  // one tree per 6x6 blocks at most, its crown is 5x5
  const treeX = Math.floor(x / 6)
  const treeZ = Math.floor(z / 6)
  const inCrown = x - treeX * 6 < 5 && z - treeZ * 6 < 5
  if (forest > 0.55 && inCrown && random(treeX, treeZ) > 0.35 && ground < 110) {
    const trunk = groundAt(treeX * 6 + 2, treeZ * 6 + 2)
    if (trunk >= SEA) return packCell(...color(58, 104, 38), 0, 15, trunk + 6)
  }
  if (forest < 0.25 && random(Math.floor(x / 5), Math.floor(z / 5)) > 0.8) return packCell(...color(200, 170, 110), 13, 15, ground + 4)
  if (ground > 125) return packCell(...color(238, 244, 246), 0, 15, ground + 1)
  if (ground > 108) return packCell(...color(125, 125, 125), 0, 15, ground + 1)
  if (ground < SEA + 2) return packCell(...color(219, 207, 163), 0, 15, ground + 1)
  return packCell(...color(110, 160, 68), 0, 15, ground + 1)
}

export class MadeUpLand implements FarLandSource {
  constructor(private readonly farLand: Pick<FarLandLayer, 'addColumn'>) {}

  request(chunks: Int32Array): void {
    const cells = new Uint32Array(COLUMN_WORDS)
    for (let i = 0; i < chunks.length; i += 2) {
      const cx = chunks[i]!
      const cz = chunks[i + 1]!
      for (let place = 0; place < 256; place++) cells.set(madeUpCell(cx * 16 + (place & 15), cz * 16 + (place >> 4)), place * 2)
      this.farLand.addColumn(cx, cz, cells)
    }
  }
}
