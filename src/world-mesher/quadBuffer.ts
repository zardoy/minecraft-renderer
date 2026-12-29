import type { MesherGeometryBucketData } from '../mesher-shared/shared'

/** How the four corners of a quad become two triangles. */
export const QuadOrder = {
  normal: 0,
  /** Cut along the other diagonal, so that the shading of the corners looks the same in all directions. */
  otherDiagonal: 1,
  /** Seen from behind. */
  back: 2
} as const

const TRIANGLES = [
  [0, 1, 2, 2, 1, 3],
  [0, 3, 2, 0, 1, 3],
  [0, 2, 1, 1, 2, 3]
]

const grown = <T extends Float32Array | Uint8Array>(array: T): T => {
  const bigger = new (array.constructor as new (length: number) => T)(array.length * 2)
  bigger.set(array)
  return bigger
}

/** Quads of one section on their way to the page. The arrays are used again for the next section. */
export class QuadBuffer {
  count = 0
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  skyLights: Float32Array
  blockLights: Float32Array
  uvs: Float32Array
  /** Of water, see `waterDepths` in the geometry. What `add` returned has the old values. */
  depths: Uint8Array
  private orders: Uint8Array

  constructor(private capacity = 512) {
    const values = (perCorner: number) => new Float32Array(capacity * 4 * perCorner)
    ;[this.positions, this.normals, this.colors] = [values(3), values(3), values(3)]
    ;[this.skyLights, this.blockLights, this.uvs] = [values(1), values(1), values(2)]
    this.orders = new Uint8Array(capacity)
    this.depths = new Uint8Array(capacity * 4)
  }

  /** @returns the number of its first corner */
  add(): number {
    if (this.count === this.capacity) this.grow()
    return this.count++ * 4
  }

  setOrder(firstCorner: number, order: number) {
    this.orders[firstCorner >> 2] = order
  }

  setCorner(corner: number, x: number, y: number, z: number, u: number, v: number, blockLight: number, skyLight: number) {
    const at = corner * 3
    this.positions[at] = x
    this.positions[at + 1] = y
    this.positions[at + 2] = z
    this.uvs[corner * 2] = u
    this.uvs[corner * 2 + 1] = v
    this.blockLights[corner] = blockLight
    this.skyLights[corner] = skyLight
  }

  setNormalAndColor(corner: number, normal: ArrayLike<number>, red: number, green: number, blue: number) {
    const at = corner * 3
    this.normals[at] = normal[0]!
    this.normals[at + 1] = normal[1]!
    this.normals[at + 2] = normal[2]!
    this.colors[at] = red
    this.colors[at + 1] = green
    this.colors[at + 2] = blue
  }

  /** All quads of the given buffers, drawn in this order. Exactly as large as they have to be. */
  static join(buffers: QuadBuffer[]): MesherGeometryBucketData {
    const quads = buffers.reduce((sum, buffer) => sum + buffer.count, 0)
    const joined = (perCorner: number, arrayOf: (buffer: QuadBuffer) => Float32Array) => {
      const result = new Float32Array(quads * 4 * perCorner)
      let offset = 0
      for (const buffer of buffers) {
        const used = arrayOf(buffer).subarray(0, buffer.count * 4 * perCorner)
        result.set(used, offset)
        offset += used.length
      }
      return result
    }
    const indices = quads * 4 > 1 << 16 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6)
    let quad = 0
    for (const { orders, count } of buffers) {
      for (let i = 0; i < count; i++, quad++) {
        const triangles = TRIANGLES[orders[i]!]!
        for (let index = 0; index < 6; index++) indices[quad * 6 + index] = quad * 4 + triangles[index]!
      }
    }
    return {
      positions: joined(3, buffer => buffer.positions),
      normals: joined(3, buffer => buffer.normals),
      colors: joined(3, buffer => buffer.colors),
      skyLights: joined(1, buffer => buffer.skyLights),
      blockLights: joined(1, buffer => buffer.blockLights),
      uvs: joined(2, buffer => buffer.uvs),
      indices
    }
  }

  private grow() {
    this.positions = grown(this.positions)
    this.normals = grown(this.normals)
    this.colors = grown(this.colors)
    this.skyLights = grown(this.skyLights)
    this.blockLights = grown(this.blockLights)
    this.uvs = grown(this.uvs)
    this.orders = grown(this.orders)
    this.depths = grown(this.depths)
    this.capacity *= 2
  }
}
