import { beforeAll, describe, expect, it } from 'vitest'
import { countFaces, cubeFacesOf, meshOf, prepareMesher, quadsOf, TestSection } from './testSection'
import type { SideName } from './sides'

const VERSION = '1.18.2'
const CUBES = { shaderCubeBlocks: true, shaderCubeCutout: true }

type TestBlock = [x: number, y: number, z: number, name: string, properties?: Record<string, string>]

const build = (blocks: TestBlock[]) => {
  const section = new TestSection(VERSION)
  for (const block of blocks) section.set(...block)
  return section
}

/** How many faces are drawn, the same whether whole cubes go to the cube shaders or not. */
const visibleFaces = (section: TestSection) => {
  const [quads, cubes] = [countFaces(meshOf(section)), countFaces(meshOf(section, CUBES))]
  expect(cubes).toBe(quads)
  return quads
}

const line = (length: number, block: (at: number) => TestBlock[]) => Array.from({ length }, (_, at) => block(at)).flat()
const stairs = (x: number, y: number, z: number, facing: string, more = {}): TestBlock => [x, y, z, 'cut_copper_stairs', { facing, ...more }]

beforeAll(prepareMesher)

describe('faces between two blocks', () => {
  it.each<[name: string, faces: number, blocks: TestBlock[]]>([
    [
      'a field of farmland on dirt has no sides inside',
      640,
      line(256, at => [
        [at % 16, 4, at >> 4, 'dirt'],
        [at % 16, 5, at >> 4, 'farmland']
      ])
    ],
    [
      'slabs on stone',
      64,
      line(16, at => [
        [at % 4, 0, at >> 2, 'stone'],
        [at % 4, 1, at >> 2, 'stone_slab']
      ])
    ],
    ['one stair block', 11, [stairs(0, 0, 0, 'east')]],
    ['two rows of stairs to the east', 116, line(8, x => [stairs(x, 0, 0, 'east'), stairs(x, 0, 1, 'east')])],
    ['two rows of stairs to the west', 116, line(8, x => [stairs(x, 0, 0, 'west'), stairs(x, 0, 1, 'west')])],
    ['stairs on stairs', 106, line(6, x => [stairs(x, 0, 0, 'east'), stairs(x, 1, 0, 'east')])],
    ['stairs that look at each other over a gap', 58, line(3, x => [stairs(x, 0, 0, 'east'), stairs(x + 4, 0, 0, 'west')])],
    [
      'glass, leaves and stone',
      20,
      [
        [0, 0, 0, 'stone'],
        [1, 0, 0, 'glass'],
        [0, 0, 1, 'oak_leaves'],
        [1, 0, 1, 'glass']
      ]
    ],
    [
      'the top of the grass block under a cactus',
      15,
      [
        [0, 0, 0, 'grass_block'],
        [0, 1, 0, 'cactus']
      ]
    ],
    [
      'cactus on cactus',
      12,
      [
        [0, 0, 0, 'cactus'],
        [0, 1, 0, 'cactus']
      ]
    ],
    [
      'two blocks of farmland',
      10,
      [
        [0, 0, 0, 'farmland'],
        [1, 0, 0, 'farmland']
      ]
    ],
    [
      'dirt under farmland',
      10,
      [
        [0, 0, 0, 'dirt'],
        [0, 1, 0, 'farmland']
      ]
    ],
    [
      'dirt on an upper slab',
      10,
      [
        [0, 0, 0, 'stone_slab', { type: 'top' }],
        [0, 1, 0, 'dirt']
      ]
    ],
    ['the high side of stairs at stone, east', 14, [stairs(0, 0, 0, 'east'), [1, 0, 0, 'stone']]],
    ['the high side of stairs at stone, south', 14, [stairs(0, 0, 0, 'south'), [0, 0, 1, 'stone']]],
    ['the low side of stairs at stone, west', 16, [stairs(0, 0, 0, 'west'), [1, 0, 0, 'stone']]],
    ['the low side of stairs at stone, north', 16, [stairs(0, 0, 0, 'north'), [0, 0, 1, 'stone']]]
  ])('%s: %i', (_name, faces, blocks) => {
    expect(visibleFaces(build(blocks))).toBe(faces)
  })

  it('has as many for stairs in every direction', () => {
    for (const facing of ['east', 'west', 'south', 'north']) {
      for (const half of ['bottom', 'top']) expect(visibleFaces(build([stairs(5, 5, 5, facing, { half })]))).toBe(11)
    }
  })

  it('draws the side of a block next to something smaller', () => {
    for (const [name, properties] of [['stone_slab', { type: 'bottom' }], ['cactus']] as Array<[string, Record<string, string>?]>) {
      const section = build([
        [4, 4, 4, 'dirt'],
        [5, 4, 4, name, properties]
      ])
      const sides = cubeFacesOf(meshOf(section, CUBES)).filter(({ block }) => block[0] === 4)
      expect(sides.map(({ side }) => side)).toContain('east')
      visibleFaces(section)
    }
  })

  it('keeps the riser of stairs, which is inside of the block (issue 81)', () => {
    const section = build([
      [1, 0, 0, 'stripped_acacia_log'],
      [1, 1, 0, 'acacia_pressure_plate'],
      [0, 0, 0, 'acacia_stairs', { facing: 'west' }],
      [2, 0, 0, 'acacia_stairs', { facing: 'east' }]
    ])
    expect(visibleFaces(section)).toBe(31)
    const risers = quadsOf(meshOf(section)).filter(({ min, max }) => min[0] === max[0] && min[0]! % 1 === 0.5)
    expect(risers.map(({ min, normal }) => [min[0], ...normal]).sort()).toEqual([
      [0.5, 1, 0, 0],
      [2.5, -1, 0, 0]
    ])
  })
})

describe('at the edge of the section', () => {
  const edges: Array<[SideName, [number, number, number], [number, number, number]]> = [
    ['up', [3, 15, 3], [3, 16, 3]],
    ['down', [3, 0, 3], [3, -1, 3]],
    ['east', [15, 3, 3], [16, 3, 3]],
    ['west', [0, 3, 3], [-1, 3, 3]],
    ['south', [3, 3, 15], [3, 3, 16]],
    ['north', [3, 3, 0], [3, 3, -1]]
  ]

  it.each(edges)('the block of the next section hides the %s side', (side, inside, outside) => {
    const sidesOf = (blocks: TestBlock[]) => cubeFacesOf(meshOf(build(blocks), CUBES)).map(face => face.side)
    expect(sidesOf([[...inside, 'stone']])).toContain(side)
    expect(
      sidesOf([
        [...inside, 'stone'],
        [...outside, 'stone']
      ])
    ).not.toContain(side)
    // what is outside is not drawn itself
    expect(sidesOf([[...outside, 'stone']])).toEqual([])
  })

  it.each(edges)('ice hides ice over the %s border', (_side, inside, outside) => {
    const faces = (blocks: TestBlock[]) => countFaces(meshOf(build(blocks)))
    expect(faces([[...inside, 'ice']])).toBe(6)
    expect(
      faces([
        [...inside, 'ice'],
        [...outside, 'ice']
      ])
    ).toBe(5)
  })
})
