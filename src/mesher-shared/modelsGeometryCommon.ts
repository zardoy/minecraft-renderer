import type { WorldBlockProvider } from 'mc-assets/dist/worldBlockProvider'

/** What is drawn for a block: parts, each with one or more variants to choose from. */
export type BlockModelPartsResolved = ReturnType<WorldBlockProvider['getAllResolvedModels0_1']>

export type BlockElement = NonNullable<BlockModelPartsResolved[0][0]['elements']>[0]

export function buildRotationMatrix(axis, degree) {
  const radians = (degree / 180) * Math.PI
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)

  const axis0 = { x: 0, y: 1, z: 2 }[axis]
  const axis1 = (axis0 + 1) % 3
  const axis2 = (axis0 + 2) % 3

  const matrix = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0]
  ]

  matrix[axis0][axis0] = 1
  matrix[axis1][axis1] = cos
  matrix[axis1][axis2] = -sin
  matrix[axis2][axis1] = +sin
  matrix[axis2][axis2] = cos

  return matrix
}

export function vecadd3(a, b) {
  if (!b) return a
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

export function vecsub3(a, b) {
  if (!b) return a
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

export function matmul3(matrix, vector): [number, number, number] {
  if (!matrix) return vector
  return [
    matrix[0][0] * vector[0] + matrix[0][1] * vector[1] + matrix[0][2] * vector[2],
    matrix[1][0] * vector[0] + matrix[1][1] * vector[1] + matrix[1][2] * vector[2],
    matrix[2][0] * vector[0] + matrix[2][1] * vector[1] + matrix[2][2] * vector[2]
  ]
}

export function matmulmat3(a, b) {
  const te = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0]
  ]

  const a11 = a[0][0]
  const a12 = a[1][0]
  const a13 = a[2][0]
  const a21 = a[0][1]
  const a22 = a[1][1]
  const a23 = a[2][1]
  const a31 = a[0][2]
  const a32 = a[1][2]
  const a33 = a[2][2]

  const b11 = b[0][0]
  const b12 = b[1][0]
  const b13 = b[2][0]
  const b21 = b[0][1]
  const b22 = b[1][1]
  const b23 = b[2][1]
  const b31 = b[0][2]
  const b32 = b[1][2]
  const b33 = b[2][2]

  te[0][0] = a11 * b11 + a12 * b21 + a13 * b31
  te[1][0] = a11 * b12 + a12 * b22 + a13 * b32
  te[2][0] = a11 * b13 + a12 * b23 + a13 * b33

  te[0][1] = a21 * b11 + a22 * b21 + a23 * b31
  te[1][1] = a21 * b12 + a22 * b22 + a23 * b32
  te[2][1] = a21 * b13 + a22 * b23 + a23 * b33

  te[0][2] = a31 * b11 + a32 * b21 + a33 * b31
  te[1][2] = a31 * b12 + a32 * b22 + a33 * b32
  te[2][2] = a31 * b13 + a32 * b23 + a33 * b33

  return te
}

/** Plain row-major product a * b (not the transposed convention of matmulmat3) */
function mulMat3(a: number[][], b: number[][]) {
  return a.map((row, i) => row.map((_, j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]))
}

/**
 * 26.x element rotation: degrees about each axis, `{ origin, x, y, z }` instead of `{ origin, axis, angle }`.
 * Applied like vanilla's `rotationZYX(z, y, x)`: a vector is rotated about z first, then y, then x.
 */
export function buildXyzRotationMatrix({ x = 0, y = 0, z = 0 }: { x?: number; y?: number; z?: number }) {
  return mulMat3(buildRotationMatrix('x', x), mulMat3(buildRotationMatrix('y', y), buildRotationMatrix('z', z)))
}

export function buildElementRotation(rotation) {
  // elements without an axis use the 26.x x/y/z form (a missing x/y/z is 0, so no rotation at all is the identity)
  const isAxisAngle = rotation.axis !== undefined
  let localMatrix = isAxisAngle ? buildRotationMatrix(rotation.axis, rotation.angle) : buildXyzRotationMatrix(rotation)
  let localShift = vecsub3(rotation.origin, matmul3(localMatrix, rotation.origin))

  // rescale is only defined for a single axis rotation
  if (rotation.rescale && isAxisAngle) {
    const FIT_TO_BLOCK_SCALE_MULTIPLIER = 2 - Math.sqrt(2)
    const angleRad = (rotation.angle * Math.PI) / 180
    const scale = Math.abs(Math.sin(angleRad)) * FIT_TO_BLOCK_SCALE_MULTIPLIER
    const axisX = rotation.axis === 'x' ? 1 : 0
    const axisY = rotation.axis === 'y' ? 1 : 0
    const axisZ = rotation.axis === 'z' ? 1 : 0
    const scaleMatrix = [
      [(1 - axisX) * scale + 1, 0, 0],
      [0, (1 - axisY) * scale + 1, 0],
      [0, 0, (1 - axisZ) * scale + 1]
    ]
    localMatrix = matmulmat3(localMatrix, scaleMatrix)
    localShift = vecsub3(rotation.origin, matmul3(localMatrix, rotation.origin))
  }
  return { localMatrix, localShift }
}

export const elemFaces = {
  up: {
    dir: [0, 1, 0],
    mask1: [1, 1, 0],
    mask2: [0, 1, 1],
    corners: [
      [0, 1, 1, 0, 1],
      [1, 1, 1, 1, 1],
      [0, 1, 0, 0, 0],
      [1, 1, 0, 1, 0]
    ]
  },
  down: {
    dir: [0, -1, 0],
    mask1: [1, 1, 0],
    mask2: [0, 1, 1],
    corners: [
      [1, 0, 1, 0, 1],
      [0, 0, 1, 1, 1],
      [1, 0, 0, 0, 0],
      [0, 0, 0, 1, 0]
    ]
  },
  east: {
    dir: [1, 0, 0],
    mask1: [1, 1, 0],
    mask2: [1, 0, 1],
    corners: [
      [1, 1, 1, 0, 0],
      [1, 0, 1, 0, 1],
      [1, 1, 0, 1, 0],
      [1, 0, 0, 1, 1]
    ]
  },
  west: {
    dir: [-1, 0, 0],
    mask1: [1, 1, 0],
    mask2: [1, 0, 1],
    corners: [
      [0, 1, 0, 0, 0],
      [0, 0, 0, 0, 1],
      [0, 1, 1, 1, 0],
      [0, 0, 1, 1, 1]
    ]
  },
  north: {
    dir: [0, 0, -1],
    mask1: [1, 0, 1],
    mask2: [0, 1, 1],
    corners: [
      [1, 0, 0, 1, 1],
      [0, 0, 0, 0, 1],
      [1, 1, 0, 1, 0],
      [0, 1, 0, 0, 0]
    ]
  },
  south: {
    dir: [0, 0, 1],
    mask1: [1, 0, 1],
    mask2: [0, 1, 1],
    corners: [
      [0, 0, 1, 0, 1],
      [1, 0, 1, 1, 1],
      [0, 1, 1, 0, 0],
      [1, 1, 1, 1, 0]
    ]
  }
}

/** How far a vertex may be from the block boundary and still count as on it (block units). */
const FACE_ON_BOUNDARY_EPS = 1e-4

/**
 * The cell a model face takes its flat light from, as an offset from the block. Like vanilla (ModelBlockRenderer, shape
 * flag 0), the neighbour in the face direction only when the face lies on the block boundary in that direction; an inset
 * or diagonal face (cross plants, slab tops, rotated elements) uses the block's own cell. Reading the neighbour for those
 * made the quad of a plant whose face direction points into a solid block take that block's light (0): one half dark.
 *
 * @param dir face direction after the block rotation, rounded to integers
 * @param vertices the face's corners in block-local coordinates (0..1)
 */
export function faceLightCellOffset(dir: readonly [number, number, number], vertices: ReadonlyArray<ArrayLike<number>>): [number, number, number] {
  let axis = -1
  for (let i = 0; i < 3; i++) {
    if (dir[i] === 0) continue
    if (axis !== -1) return [0, 0, 0] // not axis aligned: never on the boundary
    axis = i
  }
  if (axis === -1) return [0, 0, 0]
  const boundary = dir[axis]! > 0 ? 1 : 0
  for (const vertex of vertices) {
    if (Math.abs(vertex[axis]! - boundary) > FACE_ON_BOUNDARY_EPS) return [0, 0, 0]
  }
  return [dir[0], dir[1], dir[2]]
}

/**
 * Offset (from the block) of an AO / smooth light neighbour of a face corner, in the layer of the face's light cell
 * (`faceLightCellOffset`). `cornerDir` is the corner, side or diagonal direction the way the meshers build it (it
 * includes the face normal); its normal component is replaced by the light cell. So a boundary face keeps sampling the
 * neighbour layer and an inset face (ladder, slab top) samples the block's own layer, like vanilla's AmbientOcclusionFace
 * (`shapeFlags.get(0) ? pos.relative(direction) : pos`).
 */
export function aoLayerOffset(
  cornerDir: ArrayLike<number>,
  faceDir: readonly [number, number, number],
  lightCell: readonly [number, number, number]
): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0]
  for (let i = 0; i < 3; i++) out[i] = (faceDir[i] !== 0 ? 0 : Math.round(cornerDir[i]!)) + lightCell[i]!
  return out
}
