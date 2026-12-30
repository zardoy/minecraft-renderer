import { describe, expect, it } from 'vitest'
import { collectHeldLights, heldLightAt, ItemLight, MAX_HELD_LIGHTS } from './heldLights'

const item = (name: string) => ({ name })

describe.each(['1.17.1', '1.21.4'])('how bright items of %s are', version => {
  const light = new ItemLight(version)

  it('is as bright as their block after it was placed', () => {
    const levels = Object.entries({ torch: 14, soul_torch: 10, redstone_torch: 7, lantern: 15, glowstone: 15, jack_o_lantern: 15, campfire: 15, end_rod: 14 })
    expect(levels.map(([name]) => [name, light.of(item(name))])).toEqual(levels)
  })

  it('nothing for what does not shine, or not yet', () => {
    for (const name of ['stone', 'furnace', 'redstone_lamp', 'candle', 'diamond_sword', 'not_an_item']) expect([name, light.of(item(name))]).toEqual([name, 0])
    expect([light.of(undefined), light.of(null), light.of({})]).toEqual([0, 0, 0])
  })

  it('knows items without a block, and takes the brighter hand', () => {
    expect(light.of(item('lava_bucket'))).toBe(15)
    expect(light.brightestOf(item('soul_torch'), item('torch'))).toBe(14)
    expect(light.brightestOf(undefined, item('stone'))).toBe(0)
  })
})

describe('the light at a place', () => {
  const torch = { x: 100, y: 64, z: -20, level: 14 }

  it('is one level less with every block, drawn like the light of blocks', () => {
    expect(heldLightAt([torch], 100, 64, -20)).toBe(1)
    expect(heldLightAt([torch], 104, 64, -20)).toBeCloseTo(12 / 15)
    expect(heldLightAt([torch], 100, 64, -7)).toBeCloseTo(3 / 15)
    expect(heldLightAt([torch], 100, 64, -5)).toBe(0)
  })

  it('is that of the brightest one there', () => {
    const lamp = { x: 110, y: 64, z: -20, level: 15 }
    expect(heldLightAt([torch, lamp], 109, 64, -20)).toBe(1)
    expect(heldLightAt([], 109, 64, -20)).toBe(0)
  })
})

describe('the lights of a frame', () => {
  const eye = { x: 0, y: 65, z: 0 }
  const items = new ItemLight('1.21.4')
  const holder = (x: number, ...names: string[]) => ({ position: { x, y: 64, z: 0 }, items: names.map(item) })

  it('are the own one at the eye and those of others in their hands', () => {
    expect(collectHeldLights(eye, 14, [holder(5, 'stone', 'lantern'), holder(3, 'stone')], items)).toEqual([
      { x: 0, y: 65, z: 0, level: 14 },
      { x: 5, y: 65.2, z: 0, level: 15 }
    ])
    expect(collectHeldLights(eye, 0, [], items)).toEqual([])
  })

  it('are the nearest ones when there are too many, and never without the own one', () => {
    const others = [40, 7, 60, 20, 3, 12].map(x => holder(x, 'torch'))
    const xs = (ownLevel: number) => collectHeldLights(eye, ownLevel, others, items).map(({ x }) => x)
    expect(xs(0)).toEqual([3, 7, 12, 20])
    expect(xs(7)).toEqual([0, 3, 7, 12])
    expect(MAX_HELD_LIGHTS).toBe(4)
    expect(collectHeldLights(eye, 0, [holder(60, 'torch'), { ...holder(2, 'torch'), position: undefined }], items)).toEqual([])
  })
})
