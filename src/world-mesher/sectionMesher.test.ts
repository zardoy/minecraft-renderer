import { beforeAll, describe, expect, it } from 'vitest'
import MinecraftData from 'minecraft-data'
import blocksAtlases from 'mc-assets/dist/blocksAtlases.json'
import { blocksOf } from '../mesher-shared/blockTraits'
import { decodeFoliageSwayLevel } from '../mesher-shared/foliageSway'
import { Direction, DIRECTIONS, unpackVisibilitySet, VISIBILITY_SET_ALL_TRUE } from '../mesher-shared/visibilitySet'
import { meshSignature } from './meshSignature'
import { transferablesOf } from './sectionMesher'
import { countFaces, cubeFacesOf, meshOf, mesherOf, prepareMesher, quadsOf, TestSection } from './testSection'
import { makeRandom } from './testWorld'

const VERSION = '1.21.4'
const CUBES = { shaderCubeBlocks: true, shaderCubeCutout: true }

beforeAll(prepareMesher)

/** Any block of the version anywhere, in random light and biomes. */
const randomSection = (version: string, seed: number) => {
  const next = makeRandom(seed)
  const { fromState, lastState } = blocksOf(version)
  const states = Array.from({ length: 400 }, () => Math.floor(next() * lastState)).filter(state => fromState(state).name)
  const section = new TestSection(version)
  section.snapshot.biomes = Uint16Array.from({ length: 64 }, () => Math.floor(next() * 40))
  for (let x = -1; x <= 16; x++) {
    for (let y = -1; y <= 16; y++) {
      for (let z = -1; z <= 16; z++) {
        section.setLight(x, y, z, { block: Math.floor(next() * 16), sky: Math.floor(next() * 16) })
        if (next() < 0.6) section.set(x, y, z, states[Math.floor(next() * states.length)]!)
      }
    }
  }
  return section
}

describe('a section of any blocks', () => {
  it.each(['1.8.8', '1.12.2', '1.16.5', '1.17.1', '1.18.2', '1.21.4'])('of %s comes out whole, and the same whatever was meshed before', version => {
    const sections = [1, 2].map(seed => randomSection(version, seed))
    for (const config of [{}, CUBES]) {
      const meshes = sections.map(section => meshOf(section, config))
      for (const mesh of meshes) {
        expect(countFaces(mesh)).toBeGreaterThan(3000)
        for (const { positions, normals, colors, uvs, skyLights, blockLights, indices } of [mesh, mesh.blend!]) {
          const vertices = positions.length / 3
          expect([normals.length, colors.length, uvs.length * 1.5, skyLights.length * 3, blockLights.length * 3]).toEqual(Array(5).fill(vertices * 3))
          expect(indices.length).toBe(vertices * 1.5)
          for (const array of [positions, normals, colors, uvs, skyLights, blockLights]) expect(array.every(value => Math.abs(value) < 40)).toBe(true)
          expect(indices.every(index => index < vertices)).toBe(true)
        }
      }
      const again = [...sections].reverse().map(section => meshSignature(meshOf(section, config)))
      expect(again.reverse()).toEqual(meshes.map(mesh => meshSignature(mesh)))
    }
  })

  it('is empty without blocks', () => {
    const mesh = meshOf(new TestSection(VERSION), CUBES)
    expect([countFaces(mesh), mesh.blocksCount]).toEqual([0, 0])
    expect(mesh.blend).toBeUndefined()
    expect(mesh.shaderCubes).toBeUndefined()
  })

  it('refuses a snapshot that is not one', () => {
    const section = new TestSection(VERSION)
    expect(() => mesherOf(VERSION).mesh({ ...section.snapshot, light: new Uint8Array(4096) })).toThrow('wrong size')
  })
})

describe('where a section is', () => {
  it.each([
    [0, 1, 2],
    [-3, -4, 5],
    [2_062_500, 19, -2_062_500],
    [65_536, 0, 65_535]
  ])('at %i, %i, %i', (sx, sy, sz) => {
    const section = new TestSection(VERSION).set(3, 5, 7, 'stone').set(8, 8, 8, 'oak_fence')
    Object.assign(section.snapshot, { sx, sy, sz })
    const mesh = meshOf(section, CUBES)
    expect([mesh.sx, mesh.sy, mesh.sz]).toEqual([sx * 16 + 8, sy * 16 + 8, sz * 16 + 8])
    // vertices are counted from the middle of the section, so that they are exact far away
    expect(Math.max(...mesh.positions.map(Math.abs))).toBeLessThan(8)
    // the shaders read the section out of the third and fourth word
    const [, , third, fourth] = mesh.shaderCubes!.words as unknown as [number, number, number, number]
    const BIAS = 1 << 21
    expect(((fourth & 0xff_ff) | (((third >>> 19) & 63) << 16)) - BIAS).toBe(sx)
    expect(((fourth >>> 16) | (((third >>> 25) & 63) << 16)) - BIAS).toBe(sz)
    expect(((third >>> 13) & 31) - 4).toBe(sy)
    expect(cubeFacesOf(mesh).map(({ block }) => String(block))).toEqual(Array(6).fill('3,5,7'))
  })
})

it('gives its memory away and not that of the next section', () => {
  const section = new TestSection(VERSION).set(3, 5, 7, 'stone').set(8, 8, 8, 'oak_fence').set(9, 9, 9, 'water')
  const [first, second] = [meshOf(section, CUBES), meshOf(section, CUBES)]
  const buffers = transferablesOf(first)
  expect(buffers.length).toBe(7 + 7 + 1)
  structuredClone(first, { transfer: buffers })
  expect(first.positions.length).toBe(0)
  expect(meshSignature(meshOf(section, CUBES))).toBe(meshSignature(second))
})

it('marks how far the corners of plants sway, those at the ground do not', () => {
  const section = new TestSection('1.17.1')
    .set(2, 1, 2, 'grass')
    .set(5, 1, 5, 'tall_grass', { half: 'lower' })
    .set(5, 2, 5, 'tall_grass', { half: 'upper' })
    .set(10, 1, 10, 'stone')
  const { width, height } = blocksAtlases.latest
  const levels: Record<string, Record<number, number>> = {}
  for (const { corners } of quadsOf(meshOf(section))) {
    for (const { position, uv } of corners) {
      const plant = `${Math.round(position[0]! - 0.5)},${Math.round(position[2]! - 0.5)}`
      const level = decodeFoliageSwayLevel(uv[0]!, uv[1]!, width, height)
      const atHeight = Math.round(position[1]! * 16) / 16
      const known = (levels[plant] ??= {})
      expect(known[atHeight] ?? level).toBe(level)
      known[atHeight] = level
    }
  }
  expect(levels['2,2']).toEqual({ 1: 0, 2: 1 })
  expect(levels['5,5']).toEqual({ 1: 0, 2: 1, 3: 2 })
  expect(new Set(Object.values(levels['10,10'] ?? {}))).toEqual(new Set([0]))
})

describe('a model a server chose for one block', () => {
  const section = () => new TestSection(VERSION).set(4, 1, 4, 'furnace').set(8, 1, 8, 'furnace')

  it('is drawn instead of the block, only there and never by the cube shaders', () => {
    const models = { '4,1,4': 'anvil' }
    const plain = meshOf(section(), CUBES)
    const custom = meshOf(section(), CUBES, models)
    expect([cubeFacesOf(plain).length, quadsOf(plain).length]).toEqual([12, 0])
    expect(new Set(cubeFacesOf(custom).map(({ block }) => String(block)))).toEqual(new Set(['8,1,8']))
    expect(quadsOf(custom).length).toBeGreaterThan(6)
    expect(quadsOf(custom).every(({ min, max }) => min[0]! >= 4 && max[0]! <= 5)).toBe(true)
    // and gone again
    expect(meshSignature(meshOf(section(), CUBES))).toBe(meshSignature(plain))
  })

  it('turns with the block it replaces', () => {
    const facing = (direction: string) => meshOf(new TestSection(VERSION).set(4, 1, 4, 'furnace', { facing: direction }), {}, { '4,1,4': 'anvil' })
    expect(meshSignature(facing('north'))).not.toBe(meshSignature(facing('east')))
  })

  it('that does not exist leaves a hole and a note for the debug screen', () => {
    const mesher = mesherOf(VERSION, { debugModelVariant: [0] })
    mesher.takeModelInfo()
    const { snapshot } = section()
    expect(countFaces(mesher.mesh(snapshot, { '4,1,4': 'no_such_model' }))).toBe(6)
    const notes = Object.values(mesher.takeModelInfo()!)
    expect(notes.some(({ issues }) => issues.length > 0)).toBe(true)
    expect(notes.some(({ modelNames }) => modelNames.some(name => name.includes('furnace')))).toBe(true)
    // told once
    mesher.mesh(snapshot)
    expect(mesher.takeModelInfo()).toBeUndefined()
  })
})

describe('signs, heads and banners', () => {
  const section = new TestSection(VERSION)
    .set(1, 1, 1, 'oak_sign', { rotation: 5 })
    .set(2, 1, 1, 'oak_wall_sign', { facing: 'east' })
    .set(3, 1, 1, 'player_head', { rotation: 7 })
    .set(4, 1, 1, 'pink_banner', { rotation: 3 })
    .setLight(4, 1, 1, { block: 4, sky: 10 })
  Object.assign(section.snapshot, { sx: 1, sy: 2, sz: -1 })

  it('are listed by position, for the page to draw them', () => {
    const { signs, heads, banners } = meshOf(section)
    expect(signs).toEqual({ '17,33,-15': { isWall: false, isHanging: false, rotation: 5 }, '18,33,-15': { isWall: true, isHanging: false, rotation: 3 } })
    expect(heads).toEqual({ '19,33,-15': { isWall: false, rotation: 7 } })
    expect(banners).toEqual({ '20,33,-15': { isWall: false, blockName: 'pink_banner', rotation: 3, blockLightNorm: 6 / 15, skyLightNorm: 12 / 15 } })
  })

  it('are left out when they are turned off or have a model of the server', () => {
    const off = meshOf(section, { disableBlockEntityTextures: true })
    expect([off.signs, off.banners]).toEqual([{}, {}])
    expect(Object.keys(meshOf(section, {}, { '17,33,-15': 'anvil' }).signs)).toEqual(['18,33,-15'])
  })
})

describe('what can be seen through the section', () => {
  const fill = (isBlock: (x: number, y: number, z: number) => boolean, name = 'stone') => {
    const section = new TestSection(VERSION)
    for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) if (isBlock(x, y, z)) section.set(x, y, z, name)
    return meshOf(section).visibilitySet!
  }

  it('is everything when it is empty or of glass, and nothing when it is full', () => {
    expect(fill(() => false)).toBe(VISIBILITY_SET_ALL_TRUE)
    expect(fill(() => true, 'glass')).toBe(VISIBILITY_SET_ALL_TRUE)
    const full = unpackVisibilitySet(fill(() => true))
    for (const a of DIRECTIONS) for (const b of DIRECTIONS) if (a !== b) expect(full.visibilityBetween(a, b)).toBe(false)
  })

  it('goes along a tunnel', () => {
    const tunnel = unpackVisibilitySet(fill((x, y) => x !== 5 || y !== 5))
    expect(tunnel.visibilityBetween(Direction.NORTH, Direction.SOUTH)).toBe(true)
    expect(tunnel.visibilityBetween(Direction.EAST, Direction.WEST)).toBe(false)
    expect(tunnel.visibilityBetween(Direction.NORTH, Direction.UP)).toBe(false)
  })
})

it('uses the first biome when it does not know the one of the block', () => {
  const colorIn = (biome: number) => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'short_grass')
    section.snapshot.biomes[0] = biome
    return quadsOf(meshOf(section))[0]!.corners[0]!.color
  }
  expect(MinecraftData(VERSION).biomes[60_000]).toBeUndefined()
  expect(colorIn(60_000)).toEqual(colorIn(1))
})
