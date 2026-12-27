import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import Chunks from 'prismarine-chunk'
import MinecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import blocksAtlasesJson from 'mc-assets/dist/blocksAtlases.json'
import blockStatesModels from 'mc-assets/dist/blockStatesModels.json'
import legacyJson from '../../lib/preflatMap.json'
import { MesherWorld, World } from '../../mesher-shared/world'
import { MeshSnapshot, SnapshotWorld } from '../../mesher-shared/snapshotWorld'
import { setBlockStatesData } from '../../mesher-shared/models'
import { resetFaceOcclusionCache } from '../../mesher-shared/faceOcclusion'
import { convertChunkToWasm, getBlockMeta } from '../bridge/convertChunk'
import { renderWasmOutputToGeometry, WasmGeometryOutput } from '../bridge/render-from-wasm'

// The same section meshed from whole prismarine columns (what the mesh workers do) and from one 18x18x18 snapshot of the Rust store.

let wasm: typeof import('../runtime-build/wasm_mesher.js')

beforeAll(async () => {
  wasm = await import('../runtime-build/wasm_mesher.js')
  wasm.initSync(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../runtime-build/wasm_mesher_bg.wasm')))
})

const HEIGHT = 48
const NAMES =
  'stone dirt grass_block grass oak_planks planks log oak_log leaves oak_leaves glass white_stained_glass water lava oak_stairs stone_brick_stairs oak_fence fence cobblestone_wall ladder torch wall_torch redstone_wire oak_slab stone_slab snow snow_layer tallgrass short_grass poppy lily_pad vine iron_bars glass_pane furnace chest carpet white_carpet redstone_ore ice cactus sugar_cane farmland oak_door kelp seagrass'.split(
    ' '
  )

const random = (seed: number) => () => {
  seed = (Math.imul(seed ^ (seed >>> 15), 0x2c_1b_3c_6d) + 0x9e_37_79_b9) | 0
  let t = Math.imul(seed ^ (seed >>> 13), 0x85_eb_ca_6b)
  t ^= t >>> 16
  return (t >>> 0) / 4_294_967_296
}

/** Only values that exist: the renderer warns about others, and picks a model by chance. */
const legacyMetadata = (id: number) => Object.keys(legacyJson.blocks).flatMap(key => (key.startsWith(`${id}:`) ? [Number(key.split(':')[1])] : []))

const statesOf = (version: string) => {
  const mcData = MinecraftData(version)
  const preflat = !mcData.supportFeature('blockStateId')
  const stone = mcData.blocksByName.stone!
  return {
    stone: preflat ? stone.id << 4 : stone.defaultState!,
    all: NAMES.flatMap(name => {
      const block = mcData.blocksByName[name]
      if (!block) return []
      if (preflat) return legacyMetadata(block.id).map(metadata => (block.id << 4) + metadata)
      return Array.from({ length: Math.min(block.maxStateId! - block.minStateId + 1, 40) }, (_, index) => block.minStateId! + index)
    })
  }
}

type Column = { x: number; z: number; flat: ReturnType<typeof convertChunkToWasm> }

const makeWorlds = (version: string, seed: number, missing: string[]) => {
  const next = random(seed)
  const { stone, all } = statesOf(version)
  const Chunk = Chunks(version) as any
  const cellBiomes = MinecraftData(version).isNewerOrEqualTo('1.15')
  const world = new WorldWithEqualDark(version)
  const store = new wasm.WasmWorld(0, HEIGHT, true, true, false, new Uint8Array(), new Uint8Array(), new Uint32Array(), new Uint16Array())
  const columns: Column[] = []
  for (const x of [-16, 0, 16]) {
    for (const z of [-16, 0, 16]) {
      if (missing.includes(`${x},${z}`)) continue
      const chunk = new Chunk({ minY: 0, worldHeight: 256 })
      const biomes = Array.from({ length: 256 }, () => Math.floor(next() * 12))
      const biomeIds = new Uint8Array(HEIGHT * 256)
      for (let y = 0; y < HEIGHT; y++) {
        for (let cz = 0; cz < 16; cz++) {
          for (let cx = 0; cx < 16; cx++) {
            // Of the neighbour columns only the blocks next to the section can matter.
            if ((x && cx !== 15 && cx !== 0) || (z && cz !== 15 && cz !== 0)) continue
            const at = new Vec3(cx, y, cz)
            const roll = next()
            const state = roll < 0.35 ? 0 : roll < 0.6 ? stone : all[Math.floor(next() * all.length)]!
            if (state) chunk.setBlockStateId(at, state)
            chunk.setBiome(at, biomes[cellBiomes ? (cx >> 2) + (cz >> 2) * 4 + (y >> 2) * 16 : cx + cz * 16])
            biomeIds[cx + cz * 16 + y * 256] = chunk.getBiome(at)
            chunk.setBlockLight(at, Math.floor(next() * 16))
            chunk.setSkyLight(at, Math.floor(next() * 16))
          }
        }
      }
      world.columns[`${x},${z}`] = chunk
      const flat = convertChunkToWasm(chunk, version, x, z, 0, HEIGHT)
      store.loadColumn(x / 16, z / 16, flat.blockStates, biomeIds, flat.blockLight, flat.skyLight, 0)
      columns.push({ x, z, flat })
    }
  }
  return { world, store, columns }
}

const join9 = <T extends Uint8Array | Uint16Array>(parts: T[]): T => {
  const out = new (parts[0]!.constructor as any)(parts.reduce((sum, part) => sum + part.length, 0)) as T
  let offset = 0
  for (const part of parts) {
    out.set(part as any, offset)
    offset += part.length
  }
  return out
}

const meshColumns = (version: string, columns: Column[], y: number) => {
  const meta = getBlockMeta(version)
  return wasm.generate_geometry_multi(
    0,
    y,
    0,
    16,
    0,
    HEIGHT,
    0,
    Int32Array.from(columns, column => column.x),
    Int32Array.from(columns, column => column.z),
    join9(columns.map(column => column.flat.blockStates)),
    join9(columns.map(column => column.flat.blockLight)),
    join9(columns.map(column => column.flat.skyLight)),
    join9(columns.map(column => column.flat.biomesArray)),
    meta.invisibleBlocks,
    meta.transparentBlocks,
    meta.noAoBlocks,
    meta.cullIdenticalBlocks,
    meta.occludingBlocks,
    true,
    true,
    15
  ) as WasmGeometryOutput
}

const takeSnapshot = (store: InstanceType<typeof wasm.WasmWorld>, sx: number, sy: number, sz: number): MeshSnapshot => {
  const { revision, states, light, biomes, missingColumns } = store.snapshot(sx, sy, sz)!
  return { sx, sy, sz, revision, states, light, biomes, missingColumns }
}

const meshSnapshot = (version: string, { sx, sy, sz, states, light }: MeshSnapshot) => {
  const meta = getBlockMeta(version)
  return wasm.meshSnapshot(
    sx,
    sy,
    sz,
    states,
    light,
    meta.invisibleBlocks,
    meta.transparentBlocks,
    meta.noAoBlocks,
    meta.cullIdenticalBlocks,
    meta.occludingBlocks,
    true,
    true
  ) as WasmGeometryOutput
}

/** Path and values of the first difference, or undefined. `toEqual` takes seconds on arrays of this size. */
const firstDifference = (a: any, b: any, path = ''): string | undefined => {
  if (Object.is(a, b)) return undefined
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || a.constructor !== b.constructor) return `${path}: ${String(a)} and ${String(b)}`
  if (Array.isArray(a) || ArrayBuffer.isView(a)) {
    const [x, y] = [a as any, b as any]
    if (x.length !== y.length) return `${path}: ${x.length} and ${y.length} entries`
    for (let i = 0; i < x.length; i++) {
      if (Object.is(x[i], y[i])) continue
      const inside = firstDifference(x[i], y[i], `${path}[${i}]`)
      if (inside) return inside
    }
    return undefined
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const inside = firstDifference(a[key], b[key], `${path}.${key}`)
    if (inside) return inside
  }
  return undefined
}

/**
 * Where nothing is loaded, `World` gives models block light 0, although every loaded dark block has 2 of 15 (all light is brightened by 2)
 * and the Rust half of the same section uses 2 there too. The snapshot has 2 in both halves, this is the only intended difference.
 * The 1.8 chunk is always 256 high and dark above the 48 blocks of this test; there the store's world ends and the sky is open.
 */
class WorldWithEqualDark extends World {
  override getChannelLightNorm(pos: Vec3) {
    if (pos.y >= HEIGHT) return { block: 2 / 15, sky: 1 }
    const light = super.getChannelLightNorm(pos)
    return light.block === 0 ? { ...light, block: 2 / 15 } : light
  }
}

const finish = (version: string, output: WasmGeometryOutput, world: MesherWorld, y: number, shaderCubes: boolean) =>
  renderWasmOutputToGeometry(output, version, `0,${y},0`, { x: 0, y, z: 0 }, world, { sectionHeight: 16, shaderCubes, shaderCubeCutout: shaderCubes })

describe('a section meshed from a snapshot of the store', () => {
  it.each(['1.8.8', '1.12.2', '1.16.5', '1.17.1', '1.21.4'])(
    'has the geometry of the section in whole columns, %s',
    version => {
      resetFaceOcclusionCache()
      ;(globalThis as any).__wasmBlockModelCache = new Map()
      setBlockStatesData(blockStatesModels, blocksAtlasesJson, false, true, version, { blocks: MinecraftData(version).blocksArray })
      let vertices = 0
      for (const [seed, missing] of [
        [7, []],
        [8, ['16,0', '-16,-16']]
      ] as Array<[number, string[]]>) {
        const { world, store, columns } = makeWorlds(version, seed, missing)
        const snapshotWorld = new SnapshotWorld(version)
        const customModels = new Map([['0,0', { '3,20,3': 'gold_block', '0,17,9': 'oak_stairs' }]])
        world.customBlockModels = customModels
        snapshotWorld.customBlockModels = customModels
        for (const y of [0, 16, 32]) {
          const snapshot = takeSnapshot(store, 0, y / 16, 0)
          snapshotWorld.snapshot = snapshot
          const oldFaces = meshColumns(version, columns, y)
          const newFaces = meshSnapshot(version, snapshot)
          expect(firstDifference(newFaces, oldFaces)).toBeUndefined()
          for (const shaderCubes of [false, true]) {
            const oldGeometry = finish(version, oldFaces, world, y, shaderCubes)
            const newGeometry = finish(version, newFaces, snapshotWorld, y, shaderCubes)
            expect(firstDifference(newGeometry, oldGeometry)).toBeUndefined()
            vertices += newGeometry.geometry.positions.length / 3
          }
        }
        store.free()
      }
      expect(vertices).toBeGreaterThan(50_000)
    },
    60_000
  )

  it('refuses to read further than one block around the section', () => {
    const world = new SnapshotWorld('1.21.4')
    expect(() => world.getBlock(new Vec3(0, 0, 0))).toThrow('No mesh job')
    world.snapshot = {
      sx: 0,
      sy: 1,
      sz: -1,
      revision: 1,
      states: new Uint16Array(18 ** 3),
      light: new Uint8Array(18 ** 3),
      biomes: new Uint16Array(1),
      missingColumns: 0
    }
    expect(world.getBlock(new Vec3(-1, 15, -17))?.name).toBe('air')
    expect(world.getBlock(new Vec3(16, 32, 0))?.name).toBe('air')
    expect(() => world.getBlock(new Vec3(17, 16, -1))).toThrow('more than one block outside')
    expect(() => world.getChannelLightNorm(new Vec3(0, 14, -1))).toThrow('more than one block outside')
  })
})
