import { beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import Chunks from 'prismarine-chunk'
import MinecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import { packColumn } from './packColumn'

let wasm: typeof import('../wasm-mesher/runtime-build/wasm_mesher.js')

beforeAll(async () => {
  wasm = await import('../wasm-mesher/runtime-build/wasm_mesher.js')
  wasm.initSync({ module: readFileSync(new URL('../wasm-mesher/runtime-build/wasm_mesher_bg.wasm', import.meta.url)) })
})

const random = (seed: number) => () => {
  seed = (Math.imul(seed ^ (seed >>> 15), 0x2c_1b_3c_6d) + 0x9e_37_79_b9) | 0
  let t = Math.imul(seed ^ (seed >>> 13), 0x85_eb_ca_6b)
  t ^= t >>> 16
  return (t >>> 0) / 4_294_967_296
}

const makeWorld = (minY: number, height: number) =>
  new wasm.WasmWorld(minY, height, true, true, false, new Uint8Array(), new Uint8Array(), new Uint32Array(), new Uint8Array(1 << 16))

const VERSIONS = [
  { version: '1.8.8', minY: 0, height: 256 },
  { version: '1.12.2', minY: 0, height: 256 },
  { version: '1.13.2', minY: 0, height: 256 },
  { version: '1.14.4', minY: 0, height: 256 },
  { version: '1.15.2', minY: 0, height: 256 },
  { version: '1.16.5', minY: 0, height: 256 },
  { version: '1.17.1', minY: 0, height: 256 },
  { version: '1.17.1', minY: -64, height: 384 },
  { version: '1.18.2', minY: -64, height: 384 },
  { version: '1.21.4', minY: -64, height: 384 },
  { version: '1.21.4', minY: 0, height: 256 }
]

/** Sections of every kind: empty, one block, few and many different ones, more than a palette can hold. */
const fillSection = (chunk: any, sectionY: number, kind: number, maxState: number, next: () => number) => {
  const states = [0, 1, 12, 200, 3000][kind]!
  if (states === 0) return
  const palette = Array.from({ length: states }, () => Math.floor(next() * maxState))
  for (let index = 0; index < 4096; index++) {
    const at = new Vec3(index & 15, sectionY + (index >> 8), (index >> 4) & 15)
    chunk.setBlockStateId(at, states === 3000 ? Math.floor(next() * maxState) : palette[Math.floor(next() * states)]!)
    if (kind % 2 === 0) {
      chunk.setBlockLight(at, Math.floor(next() * 16))
      chunk.setSkyLight(at, Math.floor(next() * 16))
    }
  }
}

describe('packColumn', () => {
  for (const { version, minY, height } of VERSIONS) {
    it(`${version}, ${height} high from ${minY}: the store has what prismarine-chunk has`, () => {
      const next = random(version.length + height)
      const mcData = MinecraftData(version)
      const preflat = !mcData.supportFeature('blockStateId')
      const maxState = preflat ? 200 << 4 : Math.max(...mcData.blocksArray.map(block => block.maxStateId!))
      const chunk = new (Chunks(version) as any)({ minY, worldHeight: height })
      for (let section = 0; section < height / 16; section++) fillSection(chunk, minY + section * 16, section % 5, maxState, next)
      for (let y = minY; y < minY + height; y += 4) {
        for (let index = 0; index < 256; index++) chunk.setBiome(new Vec3(index & 15, y, index >> 4), Math.floor(next() * 50))
      }
      const world = makeWorld(minY, height)
      world.loadColumn(3, -2, packColumn(chunk, minY, height), 0)
      const at = new Vec3(0, 0, 0)
      const lightIsKnown = (y: number) => {
        const index = (y - minY) >> 4
        if (chunk.blockLightSections) return !!chunk.blockLightSections[index + 1]
        return !!chunk.sections[index]
      }
      const wrong: string[] = []
      for (let sectionY = minY; sectionY < minY + height; sectionY += 16) {
        const { states, light, biomes } = world.snapshot(3, sectionY / 16, -2)!
        for (let index = 0; index < 4096; index++) {
          ;[at.x, at.y, at.z] = [index & 15, sectionY + (index >> 8), (index >> 4) & 15]
          const cell = at.x + 1 + (at.z + 1) * 18 + ((index >> 8) + 1) * 324
          if (states[cell] !== chunk.getBlockStateId(at)) wrong.push(`${at} state ${states[cell]} ${chunk.getBlockStateId(at)}`)
          if (lightIsKnown(at.y) && light[cell] !== (chunk.getBlockLight(at) | (chunk.getSkyLight(at) << 4))) wrong.push(`${at} light ${light[cell]}`)
          const biome = biomes.length === 256 ? at.x + at.z * 16 : biomes.length === 64 ? (at.x >> 2) + (at.z >> 2) * 4 + ((index >> 10) & 3) * 16 : 0
          // prismarine-chunk keeps only 64 layers of 1.17 biomes apart, the packet and this copy have all of them
          if (version === '1.17.1' && height > 256) continue
          if (biomes[biome] !== chunk.getBiome(at)) wrong.push(`${at} biome ${biomes[biome]} ${chunk.getBiome(at)}`)
        }
      }
      expect(wrong.slice(0, 5)).toEqual([])
      expect(wrong).toHaveLength(0)
      world.free()
    })
  }

  it('says that light is not known when the column has none', () => {
    const chunk = new (Chunks('1.17.1') as any)({ minY: 0, worldHeight: 256 })
    chunk.setBlockStateId(new Vec3(1, 1, 1), 1)
    const world = makeWorld(0, 256)
    world.loadColumn(0, 0, packColumn(chunk, 0, 256), 0)
    expect(world.light(1, 1, 1)).toBe(-1)
    world.free()
  })

  it('fits a column into a world of another height', () => {
    const chunk = new (Chunks('1.21.4') as any)({ minY: 0, worldHeight: 256 })
    chunk.setBlockStateId(new Vec3(1, 5, 1), 9)
    const world = makeWorld(-64, 384)
    world.loadColumn(0, 0, packColumn(chunk, -64, 384), 0)
    expect(world.snapshot(0, 0, 0)!.states[2 + 2 * 18 + 6 * 324]).toBe(9)
    expect(world.snapshot(0, -4, 0)!.states.every(state => state === 0)).toBe(true)
    world.free()
  })

  it('shares no memory with the column', () => {
    const chunk = new (Chunks('1.21.4') as any)({ minY: 0, worldHeight: 16 })
    for (let index = 0; index < 4096; index++) chunk.setBlockStateId(new Vec3(index & 15, index >> 8, (index >> 4) & 15), index % 700)
    const packed = packColumn(chunk, 0, 16)
    structuredClone(packed, { transfer: [packed.buffer] })
    expect(chunk.getBlockStateId(new Vec3(5, 1, 0))).toBe(261)
  })
})
