import { expect, it } from 'vitest'
import tintsJson from './blockTints.json'
import { NO_TINT, type Tint, tintColors, tintOf, waterTint } from './tints'

const rgb = ({ color }: Tint) => color.reduce((all, channel) => all * 256 + Math.round(channel * 255), 0)
const inBiome = (block: string, biome: string) => {
  const tint = tintOf(0, block, {})
  return typeof tint === 'function' ? tint(biome) : tint
}

it('is white for faces that say nothing about it', () => {
  expect(tintOf(undefined, 'grass_block', {})).toBe(NO_TINT)
  expect(NO_TINT).toEqual({ color: [1, 1, 1], index: 0 })
})

it('goes by the biome, with a colour for those that are not in the table', () => {
  expect(rgb(inBiome('oak_leaves', 'no_such_biome'))).toBe(tintsJson.foliage.default)
  expect(rgb(inBiome('grass_block', 'no_such_biome'))).toBe(tintsJson.grass.default)
  expect(rgb(inBiome('oak_leaves', 'plains'))).not.toBe(tintsJson.foliage.default)
  expect(rgb(inBiome('vine', 'plains'))).toBe(rgb(inBiome('oak_leaves', 'plains')))
  expect(rgb(waterTint('no_such_biome'))).toBe(tintsJson.water.default)
})

it('is the same everywhere for some blocks, and by power for redstone', () => {
  for (const name of ['birch_leaves', 'spruce_leaves', 'lily_pad']) expect(typeof tintOf(0, name, {})).toBe('object')
  const powers = ['0', 15].map(power => rgb(tintOf(0, 'redstone_wire', { power }) as Tint))
  expect(new Set(powers).size).toBe(2)
})

it('has an index for the cube shaders, which have 8 bits for it', () => {
  for (const [index, color] of tintColors.entries()) expect(tintColors.findIndex(other => String(other) === String(color))).toBe(index)
  const tint = inBiome('grass_block', 'desert')
  expect(tintColors[tint.index]).toBe(tint.color)
  expect(tintColors.length).toBeLessThanOrEqual(256)
})
