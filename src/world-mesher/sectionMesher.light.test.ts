import { beforeAll, describe, expect, it } from 'vitest'
import blocksAtlases from 'mc-assets/dist/blocksAtlases.json'
import { tintColors } from '../mesher-shared/tints'
import { countFaces, cubeFacesOf, meshOf, prepareMesher, quadsOf, TestSection } from './testSection'
import { SIDES } from './sides'
import { makeRandom } from './testWorld'

const VERSION = '1.17.1'
const CUBES = { shaderCubeBlocks: true, shaderCubeCutout: true }

beforeAll(prepareMesher)

describe('light', () => {
  it('is the average of the four cells around a corner, each 2 levels brighter', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'stone').setLight(5, 5, 4, { block: 9, sky: 3 })
    const top = quadsOf(meshOf(section)).find(({ normal }) => normal[1] === 1)!
    for (const { position, block, sky } of top.corners) {
      const isNear = position[0] === 5
      expect(block * 60).toBeCloseTo(isNear ? 11 + 2 * 3 : 2 * 4, 4)
      expect(sky * 60).toBeCloseTo(isNear ? 5 + 15 * 3 : 15 * 4, 4)
    }
  })

  it('is that of the cell in front without smooth lighting, and full sky light without any', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'stone').setLight(4, 5, 4, { block: 7, sky: 1 }).setLight(5, 5, 4, { block: 9, sky: 3 })
    const lightsOf = (config: object) => {
      const [quad] = quadsOf(meshOf(section, config)).filter(({ normal }) => normal[1] === 1)
      const cube = cubeFacesOf(meshOf(section, { ...CUBES, ...config })).find(({ side }) => side === 'up')!
      const lights = quad!.corners.map(({ block, sky }) => [Math.round(block * 15), Math.round(sky * 15)])
      expect(cube.blockLight.map((block, corner) => [block, cube.skyLight[corner]])).toEqual(lights)
      return new Set(lights.map(String))
    }
    expect(lightsOf({ smoothLighting: false })).toEqual(new Set(['9,3']))
    expect(lightsOf({ enableLighting: false })).toEqual(new Set(['0,15']))
  })

  it.each(['north', 'south', 'east', 'west'])('reaches a ladder that faces %s in a shaft one block wide', facing => {
    const section = new TestSection(VERSION)
    for (let y = 0; y <= 4; y++) {
      for (let x = 3; x <= 5; x++) for (let z = 3; z <= 5; z++) section.set(x, y, z, 'stone')
      if (y > 0) section.set(4, y, 4, 'ladder', { facing }).setLight(4, y, 4, { block: 0, sky: 15 })
    }
    // the plate is inside of the block: in front of it is the ladder's own cell, not the wall across
    const ladder = quadsOf(meshOf(section, CUBES)).filter(({ min, max }) => min[1]! >= 2 && max[1]! <= 3)
    expect(ladder.length).toBeGreaterThan(0)
    for (const { corners } of ladder) for (const { sky } of corners) expect(sky).toBeGreaterThan(0.5)
  })

  it('of a plant is that of its own cell, whatever is next to it', () => {
    const section = new TestSection(VERSION).set(4, 1, 4, 'grass')
    const lights = () => new Set(quadsOf(meshOf(section, CUBES)).flatMap(({ corners }) => corners.map(({ sky }) => sky)))
    expect(lights()).toEqual(new Set([1]))
    for (const [x, z] of [
      [3, 4],
      [5, 4],
      [4, 3],
      [4, 5]
    ] as const) {
      section.set(x, 1, z, 'stone')
      expect(lights()).toEqual(new Set([1]))
    }
  })
})

describe('shading of the corners', () => {
  const shadingOf = (section: TestSection) => {
    const cube = cubeFacesOf(meshOf(section, CUBES)).find(({ block, side }) => side === 'up' && String(block) === '4,4,4')!
    return Object.fromEntries(SIDES[0]!.corners.map(([x, , z], corner) => [`${x}${z}`, cube.shading[corner]]))
  }

  it('gets darker with every block around the corner', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'stone')
    expect(shadingOf(section)).toEqual({ '00': 3, '01': 3, 10: 3, 11: 3 })
    section.set(5, 5, 5, 'stone')
    expect(shadingOf(section)).toEqual({ '00': 3, '01': 3, 10: 3, 11: 2 })
    section.set(5, 5, 4, 'stone')
    expect(shadingOf(section)).toEqual({ '00': 3, '01': 3, 10: 2, 11: 1 })
    section.set(4, 5, 5, 'stone')
    expect(shadingOf(section)).toEqual({ '00': 3, '01': 2, 10: 2, 11: 0 })
  })

  it('comes only from whole blocks that are not see-through', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'stone')
    for (const name of ['glass', 'oak_leaves', 'stone_slab', 'water', 'grass'])
      expect(shadingOf(section.set(5, 5, 4, name))).toEqual({ '00': 3, '01': 3, 10: 3, 11: 3 })
  })
})

describe('the cube shaders and the vertex format', () => {
  /** A section full of the given blocks in random light, and the cells around it. */
  const randomSection = (names: string[], seed: number) => {
    const next = makeRandom(seed)
    const section = new TestSection(VERSION)
    for (let x = -1; x <= 16; x++) {
      for (let y = -1; y <= 16; y++) {
        for (let z = -1; z <= 16; z++) {
          section.setLight(x, y, z, { block: Math.floor(next() * 16), sky: Math.floor(next() * 16) })
          if (next() < 0.5) section.set(x, y, z, names[Math.floor(next() * names.length)]!)
        }
      }
    }
    return section
  }

  it.each([
    ['leaves', ['oak_leaves', 'spruce_leaves', 'stone']],
    ['grass blocks', ['grass_block', 'stone', 'oak_leaves']],
    ['turned and mirrored textures', ['crafting_table', 'furnace', 'stone', 'dirt', 'bookshelf']]
  ])('draw the same faces: %s', (_name, names) => {
    const section = randomSection(names, 7)
    const quads = quadsOf(meshOf(section, { shadingTheme: 'vanilla' }))
    const cubes = cubeFacesOf(meshOf(section, CUBES))
    expect(quadsOf(meshOf(section, CUBES))).toEqual([])
    expect(quads.length).toBeGreaterThan(2000)
    expect(cubes.length).toBe(quads.length)

    const { width, height, tileSize } = blocksAtlases.latest
    const [columns, rows] = [width / tileSize, height / tileSize]
    for (const [index, { block, side: name, tile, tint, flipU, flipV, shading, blockLight, skyLight, isCut }] of cubes.entries()) {
      const { normal, corners, order } = quads[index]!
      const side = SIDES.find(side => side.name === name)!
      expect(normal).toEqual(side.direction)
      expect(corners.map(({ position }) => position)).toEqual(side.corners.map(([x, y, z]) => [block[0] + x, block[1] + y, block[2] + z]))
      expect(corners.map(({ block }) => Math.round(block * 15 + 1e-4))).toEqual(blockLight)
      expect(corners.map(({ sky }) => Math.round(sky * 15 + 1e-4))).toEqual(skyLight)

      const onTile = corners.map(({ uv }) =>
        [uv[0]! * columns - (tile % columns), uv[1]! * rows - Math.floor(tile / columns)].map(value => Math.round(value * 1000) / 1000 + 0)
      )
      // the lower side is turned by 180°
      const turned = (value: number, isFlipped: boolean) => (isFlipped === (name === 'down') ? value : 1 - value)
      expect(onTile).toEqual(side.corners.map(([, , , u, v]) => [turned(u, flipU), turned(v, flipV)]))

      const shade = { up: 1, down: 0.5, east: 0.6, west: 0.6, south: 0.8, north: 0.8 }[name]
      for (const [corner, { color }] of corners.entries()) {
        for (const channel of [0, 1, 2]) expect(color[channel]).toBeCloseTo(tintColors[tint]![channel]! * (shading[corner]! * 0.2 + 0.4) * shade, 4)
      }
      // the same two triangles, wherever it makes a difference
      const [one, other] = [shading[0]! + shading[3]!, shading[1]! + shading[2]!]
      if (one !== other) expect(order[1] === 3).toBe(name === 'south' || name === 'north' ? !isCut : isCut)
    }
  })

  it('leave other shapes and blended blocks to the vertex format', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'stone').set(8, 4, 8, 'oak_stairs').set(12, 4, 12, 'white_stained_glass')
    const mesh = meshOf(section, CUBES)
    expect(cubeFacesOf(mesh).length).toBe(6)
    expect(countFaces(mesh)).toBe(countFaces(meshOf(section)))
  })

  it('have leaves and grass blocks only when they are allowed to', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'stone').set(8, 4, 8, 'oak_leaves')
    expect(cubeFacesOf(meshOf(section, { shaderCubeBlocks: true })).length).toBe(6)
    expect(cubeFacesOf(meshOf(section, CUBES)).length).toBe(12)
  })

  it('draw the green edge of a grass block after the side it lies on', () => {
    const faces = cubeFacesOf(meshOf(randomSection(['grass_block', 'stone'], 3), CUBES))
    const tiles = new Map<string, number[]>()
    for (const { block, side, tile } of faces) tiles.set(`${block} ${side}`, [...(tiles.get(`${block} ${side}`) ?? []), tile])
    const pairs = [...tiles.values()].filter(({ length }) => length === 2)
    expect(pairs.length).toBeGreaterThan(100)
    expect(new Set(pairs.map(String)).size).toBe(1)
  })
})
