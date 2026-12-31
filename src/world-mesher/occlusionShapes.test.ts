import { beforeAll, describe, expect, it } from 'vitest'
import { isCovered, oppositeSide, rectOfVertices } from './occlusionShapes'
import { sideOf, SIDES, type SideName } from './sides'
import { mesherOf, prepareMesher, stateOf } from './testSection'

const VERSION = '1.18.2'
const sideNamed = (name: SideName) => SIDES.findIndex(side => side.name === name)

const shapeOf = (name: string, properties?: Record<string, string>) => mesherOf(VERSION).models.shapeOf(stateOf(VERSION, name, properties))

/** Covered pixels of one side of the block, of 256. */
const pixels = (name: string, side: SideName, properties?: Record<string, string>) => {
  const shape = shapeOf(name, properties)
  if (!shape) return 0
  let count = 0
  for (const row of shape.subarray(sideNamed(side) * 16, (sideNamed(side) + 1) * 16)) for (let bits = row; bits !== 0; bits &= bits - 1) count++
  return count
}

beforeAll(prepareMesher)

describe('what a block covers of the ones next to it', () => {
  it('is everything for a cube', () => {
    for (const { name } of SIDES) expect(pixels('stone', name)).toBe(256)
  })

  it('is nothing for what can be seen through', () => {
    expect(shapeOf('glass')).toBeNull()
    expect(shapeOf('oak_leaves')).toBeNull()
    expect(shapeOf('water')).toBeNull()
    expect(shapeOf('air')).toBeNull()
  })

  it('is as large as the block is there', () => {
    expect(pixels('cactus', 'down')).toBe(14 * 14)
    expect(pixels('cactus', 'up')).toBe(0)
    expect(pixels('farmland', 'east')).toBe(16 * 15)
    expect(pixels('farmland', 'down')).toBe(256)
    expect(pixels('farmland', 'up')).toBe(0)
    expect(pixels('cut_copper_stairs', 'west', { facing: 'west' })).toBe(256)
    expect(pixels('cut_copper_stairs', 'east', { facing: 'west' })).toBe(128)
  })

  it('goes by the model when that is a whole cube: one sinks into soul sand', () => {
    for (const { name } of SIDES) expect(pixels('soul_sand', name)).toBe(256)
  })
})

describe('a face behind a block', () => {
  const lowerHalf = [
    [1, 0, 0],
    [1, 0.5, 0],
    [1, 0, 1],
    [1, 0.5, 1]
  ]

  it('is covered when all of it is', () => {
    const east = sideNamed('east')
    const slab = shapeOf('stone_slab', { type: 'bottom' })!
    expect(oppositeSide(east)).toBe(sideNamed('west'))
    expect(isCovered(rectOfVertices(east, lowerHalf), slab, oppositeSide(east))).toBe(true)
    const wholeSide = lowerHalf.map(([x, y, z]) => [x!, y! * 2, z!])
    expect(isCovered(rectOfVertices(east, wholeSide), slab, oppositeSide(east))).toBe(false)
  })
})

it('numbers the opposite side of each side', () => {
  for (const [side, { direction }] of SIDES.entries()) expect(sideOf(direction.map(value => 0 - value) as any)).toBe(oppositeSide(side))
})
