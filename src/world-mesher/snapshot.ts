/** Cells in one direction: a section and one block on both sides of it. */
export const SNAPSHOT_SIZE = 18

/**
 * One mesh job: a section and one block around it, taken from the `WorldStore` (Rust). Geometry depends on this, the mesher config and
 * the block models of the resource pack, and on nothing else.
 */
export type MeshSnapshot = {
  /** Section coordinates, blocks / 16. */
  sx: number
  sy: number
  sz: number
  /** Goes up when something in the snapshot changed. Sent back with the geometry, the newest one wins. */
  revision: number
  /** 18³ state ids, x + z * 18 + y * 324, starting one block before the section. 0 where nothing is loaded. */
  states: Uint16Array
  /** The same cells: block light in the low half, sky light in the high half. */
  light: Uint8Array
  /** Of the section itself: 1 entry for all, 64 per 4³ blocks (x + z * 4 + y * 16) or, before 1.15, 256 per block column (x + z * 16). */
  biomes: Uint16Array
  /**
   * 18² block columns (x + z * 18): how many blocks the water at the bottom of the section and of the snapshot goes on below them. Empty
   * when the section has no surface that is near enough.
   */
  waterBelow: Uint8Array
  /** Bit per neighbour section whose column is not loaded, see `neighbourBit`. */
  missingColumns: number
}

/** Bit of a neighbouring section in the masks of a snapshot, offsets -1..1. The same as `neighbour_bit` in Rust. */
export const neighbourBit = (dx: number, dy: number, dz: number) => 1 << ((dx + 1) * 9 + (dy + 1) * 3 + dz + 1)

export type Offset = readonly [x: number, y: number, z: number]

const LAYER = SNAPSHOT_SIZE * SNAPSHOT_SIZE

/** Distance of two cells in the arrays of a snapshot. */
export const step = ([x, y, z]: Offset) => x + (z + y * SNAPSHOT_SIZE) * SNAPSHOT_SIZE

/** Cell of a block of the section, coordinates -1..16. */
export const cellAt = (x: number, y: number, z: number) => step([x + 1, y + 1, z + 1])

/** Deeper water looks like this deep. The same as `DEEPEST_WATER` in Rust. */
const DEEPEST_WATER = 16

/** Blocks of water from this cell down, with it. */
export const waterDepthAt = (cell: number, { waterBelow }: Pick<MeshSnapshot, 'waterBelow'>, isWater: (cell: number) => boolean): number => {
  let depth = 0
  for (; cell >= 0 && isWater(cell); cell -= LAYER) if (++depth === DEEPEST_WATER) return depth
  return cell < 0 ? Math.min(depth + (waterBelow[cell + LAYER] ?? 0), DEEPEST_WATER) : depth
}

export const biomeAt = ({ biomes }: Pick<MeshSnapshot, 'biomes'>, x: number, y: number, z: number): number => {
  if (biomes.length === 1) return biomes[0]!
  return biomes.length === 256 ? biomes[x + z * 16]! : biomes[(x >> 2) + (z >> 2) * 4 + (y >> 2) * 16]!
}
