import { beforeAll, beforeEach, expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import Chunks from 'prismarine-chunk'
import MinecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import PrismarineBlock from 'prismarine-block'
import blocksAtlasesJson from 'mc-assets/dist/blocksAtlases.json'
import blockStatesModels from 'mc-assets/dist/blockStatesModels.json'
import { World } from '../../mesher-shared/world'
import { setBlockStatesData } from '../../mesher-shared/models'
import { resetFaceOcclusionCache } from '../../mesher-shared/faceOcclusion'
import { convertChunkToWasm, getBlockMeta } from '../bridge/convertChunk'
import { renderWasmOutputToGeometry } from '../bridge/render-from-wasm'

// A ladder in a 1x1 shaft dug down from the surface: the shaft is sky lit, the walls are stone. The ladder's faces are
// inset (the plate is at 15.2/16), so like vanilla they take light and AO from the ladder's own layer. The smooth light and
// AO were sampled in the layer in front of the face, which in a 1x1 shaft is the opposite wall: all four samples were
// solid stone (light 0) and the ladder rendered black while the walls around it were lit.

const VERSION = '1.17.1'
const WORLD_MIN_Y = 0
const WORLD_MAX_Y = 256
const PLANT = { x: 4, y: 1, z: 4 }

let wasmModule: typeof import('../runtime-build/wasm_mesher.js')

beforeAll(async () => {
  wasmModule = await import('../runtime-build/wasm_mesher.js')
  const wasmDir = dirname(fileURLToPath(import.meta.url))
  wasmModule.initSync(readFileSync(join(wasmDir, '../runtime-build/wasm_mesher_bg.wasm')))
})

beforeEach(() => {
  resetFaceOcclusionCache()
  setBlockStatesData(blockStatesModels, blocksAtlasesJson, false, true, VERSION, { blocks: MinecraftData(VERSION).blocksArray })
  ;(globalThis as any).__wasmBlockModelCache = new Map()
})

const SHAFT_TOP = 4

function meshShaft(facing: string) {
  const mcData = MinecraftData(VERSION)
  const Block = (PrismarineBlock as any)(VERSION)
  const chunk = new (Chunks(VERSION) as any)(undefined)
  for (let y = 0; y < 8; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) chunk.setSkyLight(new Vec3(x, y, z), 15)
  const ladder = Block.fromProperties(mcData.blocksByName.ladder!.id, { facing, waterlogged: false }, 0)
  for (let y = 0; y <= SHAFT_TOP; y++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const pos = new Vec3(PLANT.x + dx, y, PLANT.z + dz)
        if (dx === 0 && dz === 0 && y > 0) {
          chunk.setBlockStateId(pos, ladder.stateId)
        } else {
          chunk.setBlockStateId(pos, mcData.blocksByName.stone!.defaultState)
          chunk.setSkyLight(pos, 0)
        }
      }
    }
  }
  const world = new World(VERSION)
  world.addColumn(0, 0, chunk.toJson())
  const meta = getBlockMeta(VERSION)
  const conversion = convertChunkToWasm(world.getColumn(0, 0)!, VERSION, 0, 0, WORLD_MIN_Y, WORLD_MAX_Y)
  const wasmResult = wasmModule.generate_geometry(
    0,
    WORLD_MIN_Y,
    0,
    WORLD_MAX_Y - WORLD_MIN_Y,
    WORLD_MIN_Y,
    WORLD_MAX_Y,
    WORLD_MIN_Y,
    conversion.blockStates,
    conversion.blockLight,
    conversion.skyLight,
    conversion.biomesArray,
    meta.invisibleBlocks,
    meta.transparentBlocks,
    meta.noAoBlocks,
    meta.cullIdenticalBlocks,
    meta.occludingBlocks,
    true,
    false,
    15
  )
  // shader cubes: the stone goes to the cube instances, the legacy geometry is only the ladders
  return renderWasmOutputToGeometry(wasmResult, VERSION, '0,0,0', { x: 8, y: 8, z: 8 }, world, { sectionHeight: 16, shaderCubes: true })
}

test.each(['north', 'south', 'east', 'west'])('a ladder facing %s in a sky lit 1x1 shaft is not black', facing => {
  const { geometry } = meshShaft(facing)
  const sky = Array.from(geometry.skyLights as ArrayLike<number>)
  const positions = geometry.positions as ArrayLike<number>
  expect(sky.length).toBeGreaterThan(0)
  // the middle ladder (y=2, section-local -6..-5) has sky lit ladders above and below it: every corner averages two lit
  // cells (own, above or below) with two stone cells, never four stone cells (0 light = 2/15 after the +2 floor)
  for (let i = 0; i < sky.length; i++) {
    const y = positions[i * 3 + 1]! + 8
    if (y < 2 || y > 3) continue
    expect(sky[i]).toBeGreaterThan(0.5)
  }
})
