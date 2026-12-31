import { beforeAll, describe, expect, it } from 'vitest'
import { type MesherGeometryOutput, WATER_DEPTH_SCALE } from '../mesher-shared/shared'
import { step } from './snapshot'
import { meshOf, prepareMesher, type Quad, quadsOf, stateOf, TestSection } from './testSection'

const VERSION = '1.21.4'
const [FRONT, BACK] = [
  [0, 1, 2, 2, 1, 3],
  [0, 2, 1, 1, 2, 3]
]

const waterOf = (mesh: MesherGeometryOutput) => quadsOf(mesh.blend)
const inBlock = (x: number, y: number, z: number) => (quad: Quad) => {
  const middle = quad.min.map((value, axis) => (value + quad.max[axis]!) / 2 - quad.normal[axis]! * 0.01)
  return [x, y, z].every((value, axis) => Math.floor(middle[axis]!) === value)
}
const isTop = ({ normal, order }: Quad) => normal[1] === 1 && String(order) === String(FRONT)

/** Heights of the surface at the four corners of a block: north west, north east, south west, south east. */
const surfaceOf = (section: TestSection, x: number, y: number, z: number, isLava = false) => {
  const mesh = meshOf(section)
  const top = quadsOf(isLava ? mesh : mesh.blend)
    .filter(isTop)
    .find(inBlock(x, y, z))!
  const height = (cornerX: number, cornerZ: number) =>
    top.corners.find(({ position }) => Math.round(position[0]!) === x + cornerX && Math.round(position[2]!) === z + cornerZ)!.position[1]! - y
  return [height(0, 0), height(1, 0), height(0, 1), height(1, 1)].map(value => Math.round(value * 9 * 100) / 100)
}

beforeAll(prepareMesher)

describe('the surface', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 7])('is lower the further it flows, level %i', level => {
    const surface = surfaceOf(new TestSection(VERSION).set(4, 4, 4, 'water', { level }), 4, 4, 4)
    // there is always a bit of it next to the block
    const height = 8 - level
    expect(surface).toEqual([height, height, height, height])
  })

  it.each([8, 9, 15])('of a falling liquid is as high as that of a source, level %i', level => {
    expect(surfaceOf(new TestSection(VERSION).set(4, 4, 4, 'lava', { level }), 4, 4, 4, true)).toEqual([8, 8, 8, 8])
  })

  it('goes up to the highest of the four blocks at a corner', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'water', { level: 5 }).set(5, 4, 4, 'water', { level: 2 }).set(3, 4, 5, 'water')
    expect(surfaceOf(section, 4, 4, 4)).toEqual([3, 6, 8, 6])
  })

  it('reaches the top of the block under more of the same', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'water', { level: 3 }).set(4, 4, 5, 'water', { level: 1 }).set(4, 5, 5, 'water')
    expect(surfaceOf(section, 4, 4, 4)).toEqual([5, 5, 9, 9])
    section.set(4, 5, 5, 'lava')
    expect(surfaceOf(section, 4, 4, 4)).toEqual([5, 5, 7, 7])
  })

  it.each<[string, Record<string, string>?]>([['kelp'], ['seagrass'], ['bubble_column'], ['oak_slab', { waterlogged: 'true' }]])(
    'does not end at %s, there is water in it',
    (name, properties) => {
      const section = new TestSection(VERSION).set(4, 4, 4, 'water', { level: 4 }).set(5, 4, 4, name, properties)
      expect(surfaceOf(section, 4, 4, 4)).toEqual([4, 8, 4, 8])
      expect(
        waterOf(meshOf(section))
          .filter(inBlock(5, 4, 4))
          .filter(isTop).length
      ).toBe(1)
    }
  )

  it.each(['1.8.8', '1.12.2'])('is the same for the flowing blocks of %s', version => {
    const [flowing, still] = [8, 9]
    const section = new TestSection(version).set(4, 4, 4, (flowing << 4) | 3).set(5, 4, 4, still << 4)
    expect(surfaceOf(section, 4, 4, 4)).toEqual([5, 8, 5, 8])
    expect(waterOf(meshOf(section)).length).toBe(2 * 10)
  })
})

describe('the sides', () => {
  const sidesOf = (quads: Quad[]) => quads.filter(({ order }) => String(order) === String(FRONT)).map(({ normal }) => String(normal))

  it('can be seen from both sides, each with its own two triangles', () => {
    const quads = waterOf(meshOf(new TestSection(VERSION).set(4, 4, 4, 'water')))
    expect(quads.length).toBe(12)
    expect(quads.map(({ order }) => String(order))).toEqual(Array.from({ length: 12 }, (_, index) => String(index % 2 ? BACK : FRONT)))
    for (let index = 0; index < 12; index += 2) {
      expect(quads[index + 1]!.corners).toEqual(quads[index]!.corners)
      expect(quads[index + 1]!.normal).toEqual(quads[index]!.normal.map(value => 0 - value))
    }
  })

  it('are hidden by the same liquid and by whole blocks, but nothing hides the surface', () => {
    const section = new TestSection(VERSION).set(4, 4, 4, 'water').set(5, 4, 4, 'water').set(4, 4, 5, 'stone').set(4, 3, 4, 'stone').set(4, 5, 4, 'stone')
    expect(sidesOf(waterOf(meshOf(section)).filter(inBlock(4, 4, 4))).sort()).toEqual(['-1,0,0', '0,0,-1', '0,1,0'])
  })

  it('are visible through glass and leaves, and beside smaller blocks', () => {
    for (const name of ['glass', 'oak_leaves', 'oak_slab', 'lava']) {
      const section = new TestSection(VERSION).set(4, 4, 4, 'water').set(5, 4, 4, name)
      expect(sidesOf(waterOf(meshOf(section)).filter(inBlock(4, 4, 4)))).toContain('1,0,0')
    }
  })

  it('are not drawn where the next chunk is still missing', () => {
    const section = new TestSection(VERSION).set(15, 4, 4, 'water')
    expect(sidesOf(waterOf(meshOf(section)))).toContain('1,0,0')
    expect(sidesOf(waterOf(meshOf(section.removeColumn(1, 0))))).toEqual(['0,1,0', '0,-1,0', '-1,0,0', '0,0,1', '0,0,-1'])
  })
})

describe('where they are drawn', () => {
  it('lava with the solid blocks, so that its faces hide each other, water with the blended ones', () => {
    const mesh = meshOf(new TestSection(VERSION).set(4, 4, 4, 'lava').set(8, 4, 8, 'water'))
    expect(quadsOf(mesh).length).toBe(12)
    expect(quadsOf(mesh).every(({ min, max }) => min[0]! >= 4 && max[0]! <= 5)).toBe(true)
    expect(quadsOf(mesh.blend).length).toBe(12)
    expect(quadsOf(mesh.blend).every(({ min, max }) => min[0]! >= 8 && max[0]! <= 9)).toBe(true)
  })

  it('water before all other blended blocks, wherever they are', () => {
    const section = new TestSection('1.17.1')
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) section.set(x, 1, z, 'ice').set(x, 2, z, 'water').set(x, 3, z, 'ice')
    const isWater = quadsOf(meshOf(section).blend).map(({ min, max }) => min[1]! + max[1]! > 4 && min[1]! + max[1]! < 6)
    expect(isWater.filter(Boolean).length).toBeGreaterThan(500)
    expect(isWater.lastIndexOf(true)).toBe(isWater.filter(Boolean).length - 1)
    expect(isWater.includes(false)).toBe(true)
  })

  it('without gaps between them', () => {
    const lake = new TestSection(VERSION).set(4, 4, 4, 'water').set(5, 4, 4, 'water')
    const [west, east] = [4, 5].map(
      x =>
        waterOf(meshOf(lake))
          .filter(isTop)
          .find(inBlock(x, 4, 4))!
    )
    expect(west!.max[0]).toBe(east!.min[0])
  })

  it('together with the block the water is in', () => {
    const [dry, wet] = ['false', 'true'].map(waterlogged => meshOf(new TestSection(VERSION).set(4, 4, 4, 'oak_stairs', { waterlogged })))
    expect(quadsOf(wet)).toEqual(quadsOf(dry))
    expect([waterOf(dry!).length, waterOf(wet!).length]).toEqual([0, 12])
  })

  it('at their colour: water by biome, lava as it is', () => {
    const colorsOf = (biome: number) => {
      const section = new TestSection(VERSION).set(4, 4, 4, 'lava').set(8, 4, 8, stateOf(VERSION, 'water'))
      section.snapshot.biomes[0] = biome
      const mesh = meshOf(section)
      return [quadsOf(mesh), quadsOf(mesh.blend)].map(quads => quads.find(isTop)!.corners[0]!.color)
    }
    const [lava, water] = colorsOf(1)
    expect(lava).toEqual([1, 1, 1])
    expect(water![2]).toBeGreaterThan(water![0]!)
    const others = Array.from({ length: 60 }, (_, biome) => String(colorsOf(biome)[1]))
    expect(new Set(others).size).toBeGreaterThan(3)
  })
})

describe('the depth of the surface', () => {
  /** In blocks, by corner: north west, north east, south west, south east. */
  const depthsOf = (section: TestSection, x: number, y: number, z: number) => {
    const { blend } = meshOf(section)
    const quads = quadsOf(blend)
    const index = quads.findIndex(quad => isTop(quad) && inBlock(x, y, z)(quad))
    const depth = (cornerX: number, cornerZ: number) => {
      const corner = quads[index]!.corners.findIndex(({ position }) => Math.round(position[0]!) === x + cornerX && Math.round(position[2]!) === z + cornerZ)
      return blend!.waterDepths![index * 4 + corner]! / WATER_DEPTH_SCALE
    }
    return [depth(0, 0), depth(1, 0), depth(0, 1), depth(1, 1)].map(value => Math.round(value * 10) / 10)
  }
  /** Still water down to `bottom`. */
  const fill = (section: TestSection, x: number, z: number, bottom: number, top: number) => {
    for (let y = bottom; y <= top; y++) section.set(x, y, z, 'water')
    return section
  }

  it('is counted to the ground, at a corner the middle of the water around it', () => {
    expect(depthsOf(fill(new TestSection(VERSION), 4, 4, 8, 10), 4, 10, 4)).toEqual([2.9, 2.9, 2.9, 2.9])
    const section = fill(fill(new TestSection(VERSION), 4, 4, 8, 10), 5, 4, 4, 10)
    expect(depthsOf(section, 4, 10, 4)).toEqual([2.9, 4.9, 2.9, 4.9])
    expect(depthsOf(section, 5, 10, 4)).toEqual([4.9, 6.9, 4.9, 6.9])
  })

  it('goes through plants and other things in the water', () => {
    const section = fill(new TestSection(VERSION), 4, 4, 2, 10).set(4, 3, 4, 'kelp_plant').set(4, 5, 4, 'oak_fence', { waterlogged: 'true' })
    expect(depthsOf(section, 4, 10, 4)[0]).toBe(8.9)
    expect(depthsOf(section.set(4, 5, 4, 'stone'), 4, 10, 4)[0]).toBe(4.9)
  })

  it('goes on below the section, as far as it matters', () => {
    const section = fill(new TestSection(VERSION), 4, 4, -1, 2)
    expect(depthsOf(section, 4, 2, 4)[0]).toBe(3.9)
    section.snapshot.waterBelow = new Uint8Array(18 * 18)
    section.snapshot.waterBelow[step([5, 0, 5])] = 6
    expect(depthsOf(section, 4, 2, 4)[0]).toBe(9.9)
    section.snapshot.waterBelow[step([5, 0, 5])] = 14
    expect(depthsOf(section, 4, 2, 4)[0]).toBe(15.9)
    // not under dry ground
    expect(depthsOf(section.set(4, -1, 4, 'stone'), 4, 2, 4)[0]).toBe(2.9)
  })

  it('is only told for water, and only for its surface seen from above', () => {
    const { blend } = meshOf(new TestSection(VERSION).set(4, 4, 4, 'water').set(4, 4, 8, 'lava').set(8, 4, 4, 'glass').set(8, 4, 8, 'ice'))
    const quads = quadsOf(blend)
    expect(blend!.waterDepths!.length).toBe(12 * 4)
    expect(quads.length).toBeGreaterThan(12)
    for (const [index, quad] of quads.slice(0, 12).entries()) {
      expect(blend!.waterDepths!.subarray(index * 4, index * 4 + 4).every(depth => depth > 0)).toBe(isTop(quad))
    }
    expect(meshOf(new TestSection(VERSION).set(8, 4, 8, 'ice')).blend!.waterDepths).toBeUndefined()
  })
})
