import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import Chunks from 'prismarine-chunk'
import MinecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import blocksAtlasesJson from 'mc-assets/dist/blocksAtlases.json'
import blockStatesModels from 'mc-assets/dist/blockStatesModels.json'
import tintsJson from '../../mesher-shared/blockTints.json'
import { World } from '../../mesher-shared/world'
import { setBlockStatesData } from '../../mesher-shared/models'
import { resetFaceOcclusionCache } from '../../mesher-shared/faceOcclusion'
import { WORD0, WORD1, WORD2 } from '../../three/shaders/cubeBlockShader'
import { convertChunkToWasm, getBlockMeta } from '../bridge/convertChunk'
import { renderWasmOutputToGeometry } from '../bridge/render-from-wasm'
import { getShaderCubeResources, remapCornersForShaderFace, resetShaderCubeResources } from '../bridge/shaderCubeBridge'

// Leaves and grass blocks can go to the cube path (16 bytes a face) instead of the vertex path. They have to come out as the
// same faces: same culling, texture, tint, AO and light. This meshes one random scene both ways and compares face by face.

const VERSION = '1.17.1'
const MAX_Y = 256

let wasmModule: typeof import('../runtime-build/wasm_mesher.js')

beforeAll(async () => {
  wasmModule = await import('../runtime-build/wasm_mesher.js')
  const dir = dirname(fileURLToPath(import.meta.url))
  wasmModule.initSync(readFileSync(join(dir, '../runtime-build/wasm_mesher_bg.wasm')))
})

beforeEach(() => {
  resetFaceOcclusionCache()
  // like the 1.21.4 data: no defaults, no constants
  ;(globalThis as any).loadedData = { ...(globalThis as any).loadedData, tints: { grass: { data: [] }, foliage: { data: [] }, constant: { data: [] } } }
  resetShaderCubeResources()
  setBlockStatesData(blockStatesModels, blocksAtlasesJson, false, true, VERSION, { blocks: MinecraftData(VERSION).blocksArray })
  ;(globalThis as any).__wasmBlockModelCache = new Map()
})

const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff
  return seed / 0x7f_ff_ff_ff
}

function meshScene(blocks: string[], seed: number) {
  const rnd = random(seed)
  const { blocksByName } = MinecraftData(VERSION)
  const chunk = new (Chunks(VERSION) as any)(undefined)
  for (let y = 0; y < 32; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const pos = new Vec3(x, y, z)
        const name = y < 16 && rnd() < 0.5 ? blocks[Math.floor(rnd() * blocks.length)]! : 'air'
        const block = blocksByName[name]!
        chunk.setBlockStateId(pos, block.defaultState)
        chunk.setSkyLight(pos, block.transparent || name === 'air' ? Math.floor(rnd() * 16) : 0)
        chunk.setBlockLight(pos, block.transparent || name === 'air' ? Math.floor(rnd() * 16) : 0)
      }
    }
  }
  const world = new World(VERSION)
  world.addColumn(0, 0, chunk.toJson())
  const meta = getBlockMeta(VERSION)
  const c = convertChunkToWasm(world.getColumn(0, 0)!, VERSION, 0, 0, 0, MAX_Y)
  const wasm = wasmModule.generate_geometry(
    0,
    0,
    0,
    MAX_Y,
    0,
    MAX_Y,
    0,
    c.blockStates,
    c.blockLight,
    c.skyLight,
    c.biomesArray,
    meta.invisibleBlocks,
    meta.transparentBlocks,
    meta.noAoBlocks,
    meta.cullIdenticalBlocks,
    meta.occludingBlocks,
    true,
    true,
    15
  )
  wasm.blocks = wasm.blocks.filter((b: any) => b.position[1] < 16)
  const mesh = (shaderCubeCutout: boolean) =>
    renderWasmOutputToGeometry(wasm, VERSION, '0,0,0', { x: 8, y: 8, z: 8 }, world, { sectionHeight: 16, shaderCubes: true, shaderCubeCutout })
  return { vertex: mesh(false), cubes: mesh(true) }
}

type Face = { key: string; tile: number; tint: number[]; ao: number[]; sky: number[]; block: number[]; flipped: boolean }
const NORMALS = ['0,1,0', '0,-1,0', '1,0,0', '-1,0,0', '0,0,1', '0,0,-1']

function facesOfWords(words: Uint32Array, from: number): Face[] {
  const faces: Face[] = []
  const palette = getShaderCubeResources()!.tintPalette
  for (let i = from; i < words.length; i += 4) {
    const [w0, w1, w2] = [words[i]!, words[i + 1]!, words[i + 2]!]
    const faceId = (w0 >>> WORD0.FACE_SHIFT) & 7
    const corner = [0, 1, 2, 3]
    // back to the mesher's corner order (the remap is its own inverse)
    const light = remapCornersForShaderFace(
      faceId,
      corner.map(k => (w1 >>> (k * WORD1.LIGHT_BITS_PER_CORNER)) & 0xff),
      0
    )
    const tint = palette.getEntry((w0 >>> WORD0.TINT_SHIFT) & 0xff)
    faces.push({
      key: `${w0 & 15},${(w0 >>> WORD0.LY_SHIFT) & 15},${(w0 >>> WORD0.LZ_SHIFT) & 15} ${faceId}`,
      tile: w2 & ((1 << WORD2.TEX_INDEX_BITS) - 1),
      tint: [tint.r, tint.g, tint.b],
      ao: remapCornersForShaderFace(
        faceId,
        corner.map(k => (w0 >>> (WORD0.AO_SHIFT + k * WORD0.AO_BITS_PER_CORNER)) & 3),
        3
      ),
      sky: light.map(l => (l >> 4) / 15),
      block: light.map(l => (l & 15) / 15),
      flipped: ((w2 >>> WORD2.DIAGONAL_FLAG_SHIFT) & 1) === 1
    })
  }
  return faces
}

describe('cutout cube faces', () => {
  it.each([
    ['leaves', ['oak_leaves', 'spruce_leaves', 'stone']],
    ['grass blocks', ['grass_block', 'stone', 'oak_leaves']]
  ])('%s: the same faces, texture, tint, AO and light as on the vertex path', (_name, blocks) => {
    const { vertex, cubes } = meshScene(blocks, 7)
    const plain = vertex.shaderCubes?.count ?? 0
    const g = vertex.geometry
    const quads = g.indices.length / 6
    expect(quads).toBeGreaterThan(1000)
    expect(cubes.geometry.indices.length).toBe(0)
    expect(cubes.shaderCubes!.count).toBe(plain + quads)

    // both paths emit in block order: pull the plain cube faces out, the rest lines up with the quads
    const plainKeys = new Map<string, number>()
    for (const f of facesOfWords(vertex.shaderCubes!.words, 0)) plainKeys.set(f.key, f.tile)
    const cutout = facesOfWords(cubes.shaderCubes!.words, 0).filter(f => !plainKeys.has(f.key))
    expect(cutout.length).toBe(quads)

    const tilesPerRow = getShaderCubeResources()!.textureIndexMapping.getTilesPerRow()
    /** side shading per direction, which the cube shader applies itself: has to be one constant per direction */
    const side = new Map<string, number>()
    let lit = 0
    for (let q = 0; q < quads; q++) {
      const face = cutout[q]!
      const v = q * 4
      const normal = [0, 1, 2].map(i => Math.round(g.normals[v * 3 + i]!) + 0).join(',')
      const min = [0, 1, 2].map(i => Math.min(...[0, 1, 2, 3].map(k => g.positions[(v + k) * 3 + i]! + 8)))
      const direction = NORMALS.indexOf(normal)
      // a face on the far side of its block starts one block further
      const cell = min.map((m, i) => Math.round(m) - (normal.split(',')[i] === '1' ? 1 : 0))
      expect(`${cell.join(',')} ${direction}`).toBe(face.key)

      const u = [0, 1, 2, 3].map(k => g.uvs[(v + k) * 2]!)
      const w = [0, 1, 2, 3].map(k => g.uvs[(v + k) * 2 + 1]!)
      expect(Math.round(Math.min(...w) * tilesPerRow) * tilesPerRow + Math.round(Math.min(...u) * tilesPerRow)).toBe(face.tile)

      // light next to columns that are not loaded differs on purpose: the vertex path reads 0 there, the WASM mesher its usual floor
      expect(Math.max(...face.tint)).toBeGreaterThan(0)
      const inside = [cell[0]!, cell[2]!].every(c => c > 0 && c < 15) && cell[1]! > 0
      if (inside) lit++
      for (let k = 0; k < 4 && inside; k++) {
        expect(Math.abs(g.skyLights[v + k]! - face.sky[k]!)).toBeLessThanOrEqual(0.5 / 15 + 1e-4)
        expect(Math.abs(g.blockLights[v + k]! - face.block[k]!)).toBeLessThanOrEqual(0.5 / 15 + 1e-4)
        for (let c = 0; c < 3; c++) {
          if (!face.tint[c]) continue
          const shade = g.colors[(v + k) * 3 + c]! / (face.tint[c]! * ((face.ao[k]! + 1) / 4))
          const known = side.get(normal)
          if (known === undefined) side.set(normal, shade)
          else expect(shade).toBeCloseTo(known, 4)
        }
      }
      // which diagonal splits the quad; on SOUTH / NORTH the shader's corners 0-3 are the mesher's 2-1. Equal sums: either will do
      const [d03, d12] = [face.ao[0]! + face.ao[3]!, face.ao[1]! + face.ao[2]!]
      if (inside && d03 !== d12) expect(g.indices[q * 6 + 1]! - v === 3).toBe(direction >= 4 ? !face.flipped : face.flipped)
    }
    expect(side.size).toBe(6)
    expect(lit).toBeGreaterThan(quads / 2)
  })

  it('tints like the vertex path in biomes the tint table does not know', () => {
    const { tintPalette } = getShaderCubeResources()!
    const color = (block: string, biome: string) => {
      const { r, g, b } = tintPalette.getEntry(tintPalette.getTintIndex(0, block, {}, biome))
      return (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255)
    }
    expect(color('oak_leaves', 'no_such_biome')).toBe(tintsJson.foliage.default)
    expect(color('grass_block', 'no_such_biome')).toBe(tintsJson.grass.default)
    expect(color('oak_leaves', 'plains')).not.toBe(tintsJson.foliage.default)
  })

  it('keeps the grass block side overlay after the side it lies on', () => {
    const { cubes } = meshScene(['grass_block', 'stone'], 3)
    const faces = facesOfWords(cubes.shaderCubes!.words, 0)
    const seen = new Map<string, number[]>()
    for (const f of faces) seen.set(f.key, [...(seen.get(f.key) ?? []), f.tile])
    const pairs = [...seen.values()].filter(tiles => tiles.length === 2)
    expect(pairs.length).toBeGreaterThan(100)
    expect(new Set(pairs.map(String)).size).toBe(1)
  })
})
