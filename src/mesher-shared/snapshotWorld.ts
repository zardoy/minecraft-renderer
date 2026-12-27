import PrismarineBlockLoader from 'prismarine-block'
import { Vec3 } from 'vec3'
import { MesherWorld, WorldCell } from './world'

const SIZE = 18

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
  /** 18³ state ids, x + z * 18 + y * 324, starting one block before the section. */
  states: Uint16Array
  /** The same cells: block light in the low half, sky light in the high half. */
  light: Uint8Array
  /** Of the section itself: 1 entry for all, 64 per 4³ blocks (x + z * 4 + y * 16) or, before 1.15, 256 per block column (x + z * 16). */
  biomes: Uint16Array
  /** Bit per neighbour section whose column is not loaded, see `neighbourBit`. */
  missingColumns: number
}

/** Bit of a neighbouring section in the masks of a snapshot, offsets -1..1. The same as `neighbour_bit` in Rust. */
export const neighbourBit = (dx: number, dy: number, dz: number) => 1 << ((dx + 1) * 9 + (dy + 1) * 3 + dz + 1)

/** The world of one mesh job. Block objects are kept between jobs, blocks and light are not: set the next `snapshot` and go on. */
export class SnapshotWorld extends MesherWorld {
  private current?: MeshSnapshot
  private readonly blockFromStateId: (stateId: number, biomeId: number) => ReturnType<WorldCell['create']>

  constructor(version: string) {
    super(version)
    const BlockClass = PrismarineBlockLoader(version)
    this.blockFromStateId = (stateId, biomeId) => BlockClass.fromStateId(stateId, biomeId)
  }

  set snapshot(snapshot: MeshSnapshot) {
    if (snapshot.states.length !== SIZE ** 3 || snapshot.light.length !== SIZE ** 3) {
      throw new Error(`Snapshot of section ${snapshot.sx},${snapshot.sy},${snapshot.sz} has a wrong size`)
    }
    this.current = snapshot
  }

  get snapshot(): MeshSnapshot {
    if (!this.current) throw new Error('No mesh job is set')
    return this.current
  }

  /** Asking for a block outside of the snapshot is a bug in the mesher: the section would not be rebuilt when that block changes. */
  private index(pos: Vec3): number {
    const { sx, sy, sz } = this.snapshot
    const x = Math.floor(pos.x) - sx * 16 + 1
    const y = Math.floor(pos.y) - sy * 16 + 1
    const z = Math.floor(pos.z) - sz * 16 + 1
    if (x < 0 || y < 0 || z < 0 || x >= SIZE || y >= SIZE || z >= SIZE) {
      throw new Error(`The mesher of section ${sx},${sy},${sz} reads block ${pos.x},${pos.y},${pos.z}, more than one block outside of it`)
    }
    return x + z * SIZE + y * SIZE * SIZE
  }

  private isLoaded(pos: Vec3): boolean {
    const { sx, sy, sz, missingColumns } = this.snapshot
    if (missingColumns === 0) return true
    return (missingColumns & neighbourBit(Math.floor(pos.x / 16) - sx, Math.floor(pos.y / 16) - sy, Math.floor(pos.z / 16) - sz)) === 0
  }

  protected readCell(pos: Vec3): WorldCell | null {
    const index = this.index(pos)
    if (!this.isLoaded(pos)) return null
    const stateId = this.snapshot.states[index]!
    const biomeId = this.biomeAt(pos)
    return { stateId, biomeId, create: () => this.blockFromStateId(stateId, biomeId) }
  }

  /** Blocks around the section get the biome of the nearest block in it. Nothing reads their biome. */
  private biomeAt(pos: Vec3): number {
    const { sx, sy, sz, biomes } = this.snapshot
    if (biomes.length === 1) return biomes[0]!
    const local = (value: number, section: number) => Math.min(Math.max(Math.floor(value) - section * 16, 0), 15)
    const [x, y, z] = [local(pos.x, sx), local(pos.y, sy), local(pos.z, sz)]
    return biomes.length === 256 ? biomes[x + z * 16]! : biomes[(x >> 2) + (z >> 2) * 4 + (y >> 2) * 16]!
  }

  getChannelLightNorm(pos: Vec3): { block: number; sky: number } {
    if (!this.config.enableLighting) return { block: 0, sky: 1 }
    const light = this.snapshot.light[this.index(pos)]!
    return { block: Math.min(15, (light & 15) + 2) / 15, sky: Math.min(15, (light >> 4) + 2) / 15 }
  }
}
