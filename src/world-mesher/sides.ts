import { type Offset, step } from './snapshot'
import { elemFaces } from '../mesher-shared/modelsGeometryCommon'

export type SideName = keyof typeof elemFaces

/** The light and the shading of one corner of a face come from the cell in front of the face and three more around the corner. */
export type CornerCells = readonly [side: number, otherSide: number, diagonal: number]

export type Side = {
  name: SideName
  direction: Offset
  /** To the cell in front of it. */
  front: number
  /** Position in the block (0 or 1) and on the texture. */
  corners: ReadonlyArray<readonly [x: number, y: number, z: number, u: number, v: number]>
  cells: readonly CornerCells[]
}

/**
 * The cells around a corner, as steps from the block.
 *
 * @param layer offset of the cell the face is seen from: the next block, or the block itself for a face inside of it
 * @param direction of the face
 * @param corner on which side of the block the corner is, -1 or 1 for each axis
 */
export const cornerCells = (layer: Offset, direction: Offset, corner: Offset): CornerCells => {
  const along = [0, 1, 2].filter(axis => direction[axis] === 0)
  const cell = (axes: number[]) => step([0, 1, 2].map(axis => layer[axis]! + (axes.includes(axis) ? corner[axis]! : 0)) as unknown as Offset)
  return [cell(along.slice(0, 1)), cell(along.slice(1)), cell(along)]
}

/** In the order the Rust side numbers them, also the face numbers of the cube shaders. */
export const SIDES: readonly Side[] = (['up', 'down', 'east', 'west', 'south', 'north'] as const).map(name => {
  const direction = elemFaces[name].dir as unknown as Offset
  const corners = elemFaces[name].corners as unknown as Side['corners']
  return {
    name,
    direction,
    front: step(direction),
    corners,
    cells: corners.map(([x, y, z]) => cornerCells(direction, direction, [x * 2 - 1, y * 2 - 1, z * 2 - 1]))
  }
})

/** -1 for a direction that is not along an axis. */
export const sideOf = ([x, y, z]: Offset) => SIDES.findIndex(({ direction }) => direction[0] === x && direction[1] === y && direction[2] === z)
