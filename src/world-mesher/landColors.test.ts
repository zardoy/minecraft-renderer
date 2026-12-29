import blocksAtlases from 'mc-assets/dist/blocksAtlases.json'
import blockStatesModels from 'mc-assets/dist/blockStatesModels.json'
import MinecraftData from 'minecraft-data'
import { describe, expect, it } from 'vitest'
import { BlockTrait, getBlockTraits } from '../mesher-shared/blockTraits'
import { defaultMesherConfig } from '../mesher-shared/shared'
import { averageTiles, LandColors } from './landColors'
import { BlockModels } from './blockModels'
import { stateOf } from './testSection'

const VERSION = '1.21.4'
const atlas = blocksAtlases.latest as unknown as {
  width: number
  height: number
  tileSize: number
  textures: Record<string, { u: number; v: number }>
}
const columns = atlas.width / atlas.tileSize

/** The colour says which tile it is: number of the tile + 1, in r and g. */
const tileColors = new Uint8Array(columns * (atlas.height / atlas.tileSize) * 4).map((_, at) => [((at >> 2) + 1) & 255, ((at >> 2) + 1) >> 8, 200, 0][at & 3]!)
const setup = {
  version: VERSION,
  blockstatesModels: blockStatesModels,
  blocksAtlas: blocksAtlases as any,
  config: { ...defaultMesherConfig, version: VERSION }
}
const colors = new LandColors(setup, new BlockModels(setup), tileColors)
const biomeOf = (name: string) => MinecraftData(VERSION).biomesArray.find(biome => biome.name === name)!.id

const paint = (state: number, { biome = 'plains', top = 70, light = 0xf0 } = {}) => {
  const [word0, word1] = colors.paint({
    type: 'land',
    world: 1,
    chunks: Int32Array.of(0, 0),
    states: new Uint16Array(256).fill(state),
    biomes: new Uint16Array(256).fill(biomeOf(biome)),
    tops: new Int16Array(256).fill(top),
    light: new Uint8Array(256).fill(light)
  }) as unknown as [number, number]
  return {
    color: [word0 & 255, (word0 >> 8) & 255, (word0 >> 16) & 255],
    blockLight: (word0 >>> 24) & 15,
    skyLight: word0 >>> 28,
    top: (word1 & 0x1f_ff) - 4096,
    isWater: ((word1 >> 13) & 1) === 1,
    isNothing: word0 === 0 && word1 === 0
  }
}
const colorOfTexture = (name: string) => {
  const { u, v } = atlas.textures[name]!
  const tile = Math.round((v * atlas.height) / atlas.tileSize) * columns + Math.round((u * atlas.width) / atlas.tileSize) + 1
  return [tile & 255, tile >> 8, 200]
}
const tinted = (color: number[], tint: number) => color.map((value, channel) => Math.round((value * ((tint >> (16 - channel * 8)) & 255)) / 255))

describe('the colour of a block from far above', () => {
  it.each([
    ['stone', {}, 'stone'],
    ['oak_log', { axis: 'y' }, 'oak_log_top'],
    ['oak_log', { axis: 'x' }, 'oak_log'],
    ['oak_stairs', {}, 'oak_planks'],
    ['smooth_stone_slab', { type: 'bottom' }, 'smooth_stone'],
    ['snow', { layers: 1 }, 'snow'],
    ['red_carpet', {}, 'red_wool'],
    ['farmland', { moisture: 7 }, 'farmland_moist'],
    ['lava', {}, 'lava_still'],
    // not under water from above, although there is water in it
    ['stone_slab', { type: 'top', waterlogged: true }, 'stone']
  ])('%s %o', (name, properties, texture) => {
    expect(paint(stateOf(VERSION, name, properties))).toMatchObject({ color: colorOfTexture(texture), isWater: false, top: 70 })
  })

  it('has the tint of the biome', () => {
    expect(paint(stateOf(VERSION, 'grass_block')).color).toEqual(tinted(colorOfTexture('grass_block_top'), 9_551_193))
    expect(paint(stateOf(VERSION, 'grass_block'), { biome: 'desert' }).color).toEqual(tinted(colorOfTexture('grass_block_top'), 12_564_309))
    expect(paint(stateOf(VERSION, 'oak_leaves'), { biome: 'swamp' }).color).toEqual(tinted(colorOfTexture('oak_leaves'), 6_975_545))
    // the same in every biome
    expect(paint(stateOf(VERSION, 'spruce_leaves'), { biome: 'swamp' }).color).toEqual(tinted(colorOfTexture('spruce_leaves'), 6_396_257))
  })

  it.each(['water', 'kelp', 'seagrass', 'bubble_column'])('%s is water', name => {
    expect(paint(stateOf(VERSION, name), { biome: 'swamp' })).toMatchObject({ color: tinted(colorOfTexture('water_still'), 6_388_580), isWater: true })
  })

  it('is as bright as the mesher makes blocks', () => {
    expect(paint(1, { light: 0x37 })).toMatchObject({ blockLight: 9, skyLight: 5 })
    expect(paint(1, { light: 0xff })).toMatchObject({ blockLight: 15, skyLight: 15 })
  })

  it('knows places without any block, and heights below zero', () => {
    expect(paint(0, { top: -32_768 }).isNothing).toBe(true)
    expect(paint(1, { top: -63 }).top).toBe(-63)
  })
})

describe('what counts from above', () => {
  const traits = getBlockTraits(VERSION)
  const has = (trait: number, name: string, properties = {}) => (traits[stateOf(VERSION, name, properties)]! & trait) !== 0

  it.each(['air', 'cave_air', 'barrier', 'short_grass', 'poppy', 'torch', 'rail', 'redstone_wire', 'oak_sapling', 'vine'])('%s is looked through', name => {
    expect(has(BlockTrait.lookThrough, name)).toBe(true)
  })

  it.each(['stone', 'water', 'lava', 'kelp', 'seagrass', 'oak_leaves', 'glass', 'snow', 'red_carpet', 'lily_pad', 'powder_snow', 'oak_slab'])(
    '%s is not',
    name => {
      expect(has(BlockTrait.lookThrough, name)).toBe(false)
    }
  )

  it('only thin layers are covers', () => {
    const names = ['snow', 'moss_carpet', 'lily_pad', 'snow_block', 'oak_slab', 'grass_block', 'short_grass']
    expect(names.filter(name => has(BlockTrait.cover, name))).toEqual(['snow', 'moss_carpet', 'lily_pad'])
  })
})

describe('averageTiles', () => {
  it('averages light, not numbers, and leaves out what is see-through', () => {
    // two tiles of 2x2: black and white, and red with holes that have a colour of their own
    const [black, white, red, hole] = [
      [0, 0, 0, 255],
      [255, 255, 255, 255],
      [200, 0, 0, 255],
      [0, 255, 0, 0]
    ]
    const pixels = [black, white, red, hole, white, black, hole, red] as number[][]
    expect([...averageTiles(Uint8Array.from(pixels.flat()), 4, 2, 2)]).toEqual([180, 180, 180, 0, 200, 0, 0, 0])
  })
})
