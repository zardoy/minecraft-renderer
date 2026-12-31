import { SIDES } from './sides'

const FULL_ROW = 0xff_ff
const ROWS = 16

/** Which of the 16x16 pixels of its six sides a block covers: a row of bits per pixel row, `ROWS` per side. */
export type OcclusionShape = Uint16Array

/** The part of a side of the block that a face of its model takes. */
export type SideRect = { firstRow: number; lastRow: number; bits: number }

/** The two axes of a side: along its rows, and from row to row. */
const PLANE_AXES = SIDES.map(({ direction }) => (direction[1] === 0 ? (direction[0] === 0 ? [0, 1] : [2, 1]) : [0, 2]) as [number, number])

/** 2 for 1 and so on: sides come in pairs. */
export const oppositeSide = (side: number) => side ^ 1

/** Of a rectangle between two corners of a box (0 to 1). Nothing smaller than a pixel counts. */
const rectOn = (side: number, from: readonly number[], to: readonly number[]): SideRect => {
  const [u, v] = PLANE_AXES[side]!
  const first = (value: number) => Math.max(0, Math.floor(value * 16 + 1e-3))
  const last = (value: number) => Math.min(15, Math.ceil(value * 16 - 1e-3) - 1)
  let bits = 0
  for (let bit = first(from[u]!); bit <= last(to[u]!); bit++) bits |= 1 << bit
  return { firstRow: first(from[v]!), lastRow: last(to[v]!), bits }
}

export const rectOfVertices = (side: number, vertices: ReadonlyArray<readonly number[]>): SideRect => {
  const extreme = (pick: (...values: number[]) => number) => [0, 1, 2].map(axis => pick(...vertices.map(vertex => vertex[axis]!)))
  return rectOn(side, extreme(Math.min), extreme(Math.max))
}

/** Whether nothing can be seen of `rect` behind a block of this shape on the given side of it. */
export const isCovered = (rect: SideRect, shape: OcclusionShape, side: number): boolean => {
  for (let row = rect.firstRow; row <= rect.lastRow; row++) {
    if ((rect.bits & ~shape[side * ROWS + row]!) !== 0) return false
  }
  return true
}

/** Sides (a bit for each) where the model of the block is a whole wall. The collision boxes are smaller for some, like soul sand. */
export const shapeOfSides = (fullSides: number): OcclusionShape => {
  const shape = new Uint16Array(SIDES.length * ROWS)
  for (let side = 0; side < SIDES.length; side++) if (fullSides & (1 << side)) shape.fill(FULL_ROW, side * ROWS, (side + 1) * ROWS)
  return shape
}

export const shapeOfBoxes = (boxes: number[][]): OcclusionShape => {
  const shape = new Uint16Array(SIDES.length * ROWS)
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-5
  for (const box of boxes) {
    const [from, to] = [box.slice(0, 3), box.slice(3)]
    for (const [side, { direction }] of SIDES.entries()) {
      const axis = direction.findIndex(value => value !== 0)
      if (!near(direction[axis]! > 0 ? to[axis]! : from[axis]!, direction[axis]! > 0 ? 1 : 0)) continue
      const { firstRow, lastRow, bits } = rectOn(side, from, to)
      for (let row = firstRow; row <= lastRow; row++) shape[side * ROWS + row]! |= bits
    }
  }
  return shape
}
