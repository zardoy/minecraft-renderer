/**
 * Turns SLAB layers of the tunnel into faces, ready for the GPU: no block storage, no general mesher.
 *
 * Face, 4 x uint32:
 *   0  x | y << 8 | z << 16 | direction << 20 | ambient occlusion (4 x 2 bits) << 23
 *   1  material (see tunnel.ts) | other diagonal << 30
 *   2  light of corners 0 and 1, 5 bits per channel, 16 bits per corner
 *   3  light of corners 2 and 3
 */
import { EMISSIVE, type Tunnel } from './tunnel'

export const SLAB = 16
export const FACE_WORDS = 4
export const MAX_FACES = 6144
const LIGHT_REACH = 15
const LAYERS = 64
const CELLS = 4096

// direction: 0 +x, 1 -x, 2 +y, 3 -y, 4 +z, 5 -z; u x v = normal, so the corners 0 1 2, 2 1 3 are counterclockwise
const NX = [1, -1, 0, 0, 0, 0],
  NY = [0, 0, 1, -1, 0, 0],
  NZ = [0, 0, 0, 0, 1, -1]
const UX = [0, 0, 0, 1, 1, 0],
  UY = [1, 0, 0, 0, 0, 1],
  UZ = [0, 1, 1, 0, 0, 0]
const VX = [0, 0, 1, 0, 0, 1],
  VY = [0, 1, 0, 0, 1, 0],
  VZ = [1, 0, 0, 1, 0, 0]

export type SlabResult = { faces: number; originX: number; originY: number; dropped: number }

/**
 * Layers live in a ring of 64, x and y wrap at 64 as well (the tunnel is narrower than that). So a layer is computed once
 * and serves the slabs before and after it, wherever the tunnel turns.
 */
export class SlabBuilder {
  private readonly tunnel: Tunnel
  private readonly air = new Uint8Array(LAYERS * CELLS)
  private readonly airZ = new Float64Array(LAYERS).fill(NaN)
  private readonly lamps: number[][] = Array.from({ length: LAYERS }, () => [])
  private readonly lampZ = new Float64Array(LAYERS).fill(NaN)
  private readonly light = [0, 1, 2].map(() => new Uint8Array(LAYERS * CELLS))
  private readonly queue = new Int32Array(1 << 18)

  constructor(tunnel: Tunnel) {
    this.tunnel = tunnel
  }

  private ensureAir(z: number): void {
    const l = z & 63
    if (this.airZ[l] === z) return
    this.tunnel.fillLayer(z, this.air, l << 12)
    this.airZ[l] = z
  }

  private isAir(x: number, y: number, z: number): number {
    return this.air[((z & 63) << 12) | ((y & 63) << 6) | (x & 63)]!
  }

  /** Lamps of a layer that touch air, as pairs (air cell next to it, material). */
  private ensureLamps(z: number): number[] {
    const l = z & 63,
      list = this.lamps[l]!
    if (this.lampZ[l] === z) return list
    list.length = 0
    this.lampZ[l] = z
    const x0 = Math.floor(this.tunnel.centerX(z)) - 32,
      y0 = Math.floor(this.tunnel.centerY(z)) - 32
    for (let y = y0; y < y0 + 64; y++)
      for (let x = x0; x < x0 + 64; x++) {
        if (this.isAir(x, y, z)) continue
        let material = -1
        for (let d = 0; d < 6; d++) {
          const ax = x + NX[d]!,
            ay = y + NY[d]!,
            az = z + NZ[d]!
          if (!this.isAir(ax, ay, az)) continue
          if (material < 0) material = this.tunnel.material(x, y, z)
          if (!(material & EMISSIVE)) break
          list.push(((az & 63) << 12) | ((ay & 63) << 6) | (ax & 63), material)
        }
      }
    return list
  }

  private flood(z0: number): void {
    const from = z0 - LIGHT_REACH,
      to = z0 + SLAB + LIGHT_REACH
    for (let z = from - 1; z <= to; z++) this.ensureAir(z)
    const { air, queue } = this,
      mask = queue.length - 1
    for (let c = 0; c < 3; c++) {
      const light = this.light[c]!
      light.fill(0)
      let head = 0,
        tail = 0
      for (let z = from; z < to; z++) {
        const lamps = this.ensureLamps(z)
        for (let i = 0; i < lamps.length; i += 2) {
          const level = Math.round((((lamps[i + 1]! >>> (c * 8)) & 255) / 255) * 14),
            cell = lamps[i]!
          if (level > light[cell]!) {
            light[cell] = level
            queue[tail++ & mask] = cell
          }
        }
      }
      const first = from & 63,
        last = (to - 1) & 63
      while (head !== tail) {
        const cell = queue[head++ & mask]!,
          level = light[cell]! - 1
        if (level <= 0) continue
        const x = cell & 63,
          y = (cell >> 6) & 63,
          l = cell >> 12
        for (let d = 0; d < 6; d++) {
          if ((d === 4 && l === last) || (d === 5 && l === first)) continue
          const n = (((l + NZ[d]!) & 63) << 12) | (((y + NY[d]!) & 63) << 6) | ((x + NX[d]!) & 63)
          if (air[n] && light[n]! < level) {
            light[n] = level
            queue[tail++ & mask] = n
          }
        }
      }
    }
  }

  /** Writes the faces of layers index * SLAB .. + SLAB to `out`. */
  build(index: number, out: Uint32Array): SlabResult {
    const { tunnel, air } = this
    const z0 = index * SLAB
    const originX = Math.floor(tunnel.centerX(z0 + SLAB / 2)) - 128,
      originY = Math.floor(tunnel.centerY(z0 + SLAB / 2)) - 128
    for (let z = z0 - 1; z <= z0 + SLAB; z++) this.ensureAir(z)
    let anyLit = false
    for (let z = z0; z < z0 + SLAB; z++) if (tunnel.lit(z) > 0) anyLit = true
    if (anyLit) this.flood(z0)

    const [red, green, blue] = this.light as [Uint8Array, Uint8Array, Uint8Array]
    const max = Math.floor(out.length / FACE_WORDS)
    const corner = [0, 0, 0, 0]
    let faces = 0,
      dropped = 0
    for (let z = z0; z < z0 + SLAB; z++) {
      const lit = anyLit ? tunnel.lit(z) : 0
      const x0 = Math.floor(tunnel.centerX(z)) - 32,
        y0 = Math.floor(tunnel.centerY(z)) - 32
      for (let y = y0; y < y0 + 64; y++)
        for (let x = x0; x < x0 + 64; x++) {
          // solid blocks show their faces towards air; walking the solid side gives every face its owner
          if (this.isAir(x, y, z)) continue
          let material = -1
          for (let d = 0; d < 6; d++) {
            const ax = x + NX[d]!,
              ay = y + NY[d]!,
              az = z + NZ[d]!
            if (!this.isAir(ax, ay, az)) continue
            if (faces === max) {
              dropped++
              continue
            }
            if (material < 0) material = tunnel.material(x, y, z)
            const front = ((az & 63) << 12) | ((ay & 63) << 6) | (ax & 63)
            let ao = 0
            for (let k = 0; k < 4; k++) {
              const su = k & 1 ? 1 : -1,
                sv = k & 2 ? 1 : -1
              const ux = UX[d]! * su,
                uy = UY[d]! * su,
                uz = UZ[d]! * su,
                vx = VX[d]! * sv,
                vy = VY[d]! * sv,
                vz = VZ[d]! * sv
              const c1 = (((az + uz) & 63) << 12) | (((ay + uy) & 63) << 6) | ((ax + ux) & 63)
              const c2 = (((az + vz) & 63) << 12) | (((ay + vy) & 63) << 6) | ((ax + vx) & 63)
              const c3 = (((az + uz + vz) & 63) << 12) | (((ay + uy + vy) & 63) << 6) | ((ax + ux + vx) & 63)
              const a1 = air[c1]!,
                a2 = air[c2]!,
                a3 = a1 | a2 ? air[c3]! : 0
              ao |= (a1 + a2 + a3) << (k * 2)
              if (lit === 0) corner[k] = 0x7fff
              else {
                const n = 1 + a1 + a2 + a3,
                  scale = (lit * 31) / (15 * n),
                  base = (1 - lit) * 31 + 0.5
                const r = base + (red[front]! + a1 * red[c1]! + a2 * red[c2]! + a3 * red[c3]!) * scale
                const g = base + (green[front]! + a1 * green[c1]! + a2 * green[c2]! + a3 * green[c3]!) * scale
                const b = base + (blue[front]! + a1 * blue[c1]! + a2 * blue[c2]! + a3 * blue[c3]!) * scale
                corner[k] = r | 0 | ((g | 0) << 5) | ((b | 0) << 10)
              }
            }
            const flip = (ao & 3) + (ao >> 6) > ((ao >> 2) & 3) + ((ao >> 4) & 3) ? 1 << 30 : 0
            const o = faces++ * FACE_WORDS
            out[o] = (x - originX) | ((y - originY) << 8) | ((z - z0) << 16) | (d << 20) | (ao << 23)
            out[o + 1] = material | flip
            out[o + 2] = corner[0]! | (corner[1]! << 16)
            out[o + 3] = corner[2]! | (corner[3]! << 16)
          }
        }
    }
    return { faces, originX, originY, dropped }
  }
}
