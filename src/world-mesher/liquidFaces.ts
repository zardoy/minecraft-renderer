import { WATER_DEPTH_SCALE } from '../mesher-shared/shared'
import { type Color, waterTint } from '../mesher-shared/tints'
import type { BlockFacts } from './blockFacts'
import type { LiquidTexture } from './blockModels'
import { type QuadBuffer, QuadOrder } from './quadBuffer'
import { SIDES } from './sides'
import { step } from './snapshot'

const ABOVE = step([0, 1, 0])
/** Keeps the surface away from the blocks it touches. */
const GAP = 0.0001
/** Water is darker from the side. */
const sideShade = (name: string) => ({ east: 0.6, west: 0.6, south: 0.8, north: 0.8 })[name] ?? 1

/** What the liquids read of the section, by cell of the snapshot. */
export type LiquidSurroundings = {
  factsAt: (cell: number) => BlockFacts
  isLoaded: (cell: number) => boolean
  /** Blocks of water from this cell down, with it. */
  waterDepth: (cell: number) => number
  /** 0 to 15 */
  blockLight: (cell: number) => number
  skyLight: (cell: number) => number
  smoothLighting: boolean
}

/** Surface of `liquid` in this cell, in blocks. Next to it there is always a bit, so that the surface has no holes. */
const heightAt = (liquid: BlockFacts['liquid'], cell: number, { factsAt }: LiquidSurroundings): number => {
  const block = factsAt(cell)
  if (block.liquid !== liquid) return 1 / 9
  if (factsAt(cell + ABOVE).liquid === liquid) return 1
  return (block.level >= 8 ? 8 : 8 - block.level) / 9
}

/** The water or lava of one block, from both sides. Coordinates are those in the section. */
export const addLiquid = (
  out: QuadBuffer,
  [x, y, z]: readonly [number, number, number],
  cell: number,
  texture: LiquidTexture,
  biome: string,
  around: LiquidSurroundings
) => {
  const { liquid } = around.factsAt(cell)
  const heights = Array.from({ length: 9 }, (_, index) => heightAt(liquid, cell + step([(index % 3) - 1, 0, Math.floor(index / 3) - 1]), around))
  /** At a corner of the block it is as high as the highest of the four that meet there. */
  const cornerHeight = (east: number, south: number) => {
    const first = east + south * 3
    return Math.max(heights[first]!, heights[first + 1]!, heights[first + 3]!, heights[first + 4]!)
  }
  /** Of the water below the surface: the middle of the blocks that have it at this corner. */
  const cornerDepth = (east: number, south: number) => {
    const around4 = [0, -1].flatMap(x => [0, -1].map(z => cell + step([east + x, 0, south + z])))
    const depths = around4.filter(at => around.factsAt(at).liquid === 'water').map(at => around.waterDepth(at))
    return depths.reduce((sum, depth) => sum + depth, 0) / depths.length - 1 + cornerHeight(east, south)
  }
  const color: Color = liquid === 'water' ? waterTint(biome).color : [1, 1, 1]

  for (const { name, front, corners, cells, direction } of SIDES) {
    const beside = cell + front
    if (!around.isLoaded(beside)) continue
    const neighbour = around.factsAt(beside)
    if (neighbour.liquid === liquid) continue
    if (neighbour.fullCube && !neighbour.transparent && name !== 'up') continue

    const shade = liquid === 'water' ? sideShade(name) : 1
    const [face, back] = [out.add(), out.add()]
    out.setOrder(face, QuadOrder.normal)
    out.setOrder(back, QuadOrder.back)
    const away = direction.map(value => -value)
    // only straight back: moved to the side as well, there would be gaps between the surfaces of a lake
    const inset = direction.map(value => -value * GAP)
    for (const [corner, [cx, cy, cz, u, v]] of corners.entries()) {
      const height = cornerHeight(cx, cz)
      const lights = around.smoothLighting ? [beside, ...cells[corner]!.map(offset => cell + offset)] : [beside]
      const average = (light: (cell: number) => number) => lights.reduce((sum, at) => sum + light(at), 0) / lights.length / 15
      const [blockLight, skyLight] = [average(around.blockLight), average(around.skyLight)]
      out.depths[face + corner] = liquid === 'water' && name === 'up' ? Math.max(1, Math.round(cornerDepth(cx, cz) * WATER_DEPTH_SCALE)) : 0
      out.depths[back + corner] = 0
      for (const [quad, normal] of [
        [face, direction],
        [back, away]
      ] as const) {
        out.setCorner(
          quad + corner,
          (cx ? 1 : 0) + inset[0]! + x - 8,
          (cy ? height : 0) + inset[1]! + y - 8,
          (cz ? 1 : 0) + inset[2]! + z - 8,
          u * texture.su + texture.u,
          v * texture.sv * (cy ? 1 : height) + texture.v,
          blockLight,
          skyLight
        )
        out.setNormalAndColor(quad + corner, normal, color[0] * shade, color[1] * shade, color[2] * shade)
      }
    }
  }
}
