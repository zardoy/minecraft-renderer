import { describe, expect, it } from 'vitest'
import { OcclusionGrid } from './occlusionGrid'
import { SectionOcclusionGraph, buildOcclusionSectionRecord } from '../three/occlusion/sectionOcclusionGraph'
import { Direction, VISIBILITY_SET_ALL_TRUE, VisibilitySet, packVisibilitySet } from '../mesher-shared/visibilitySet'

const MIN_Y = -4
const HEIGHT = 24

const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff
  return seed / 0x7f_ff_ff_ff
}

/** Two random groups of connected faces, like a section with two caves in it. */
const randomSet = (rnd: () => number): number => {
  const roll = rnd()
  if (roll < 0.35) return 0
  if (roll < 0.6) return VISIBILITY_SET_ALL_TRUE
  const set = new VisibilitySet()
  for (let group = 0; group < 2; group++) {
    const faces = new Set<Direction>()
    for (let face = 0; face < 6; face++) if (rnd() < 0.45) faces.add(face as Direction)
    set.add(faces)
  }
  return packVisibilitySet(set)
}

const build = (radius: number, centerX: number, centerZ: number, set: () => number) => {
  const grid = new OcclusionGrid()
  grid.configure(MIN_Y, HEIGHT)
  const graph = new SectionOcclusionGraph()
  for (let cx = centerX - radius; cx <= centerX + radius; cx++) {
    for (let cz = centerZ - radius; cz <= centerZ + radius; cz++) {
      grid.addColumn(cx, cz)
      for (let sy = MIN_Y; sy < MIN_Y + HEIGHT; sy++) {
        const visibility = set()
        grid.setSection(cx, sy, cz, visibility)
        const key = `${cx * 16},${sy * 16},${cz * 16}`
        graph.setSection(key, buildOcclusionSectionRecord(key, visibility, 16))
      }
    }
  }
  const compare = (cx: number, sy: number, cz: number) => {
    grid.rebuild(cx, sy, cz)
    graph.runFullUpdate(`${cx * 16},${sy * 16},${cz * 16}`, {
      smartCull: true,
      cameraWorldX: cx * 16,
      cameraWorldY: sy * 16,
      cameraWorldZ: cz * 16,
      sectionHeight: 16,
      worldMinY: MIN_Y * 16,
      worldMaxY: (MIN_Y + HEIGHT) * 16
    })
    const expected = [...graph.getVisibleKeys()].sort()
    const actual: string[] = []
    for (let x = centerX - radius; x <= centerX + radius; x++)
      for (let z = centerZ - radius; z <= centerZ + radius; z++)
        for (let y = MIN_Y; y < MIN_Y + HEIGHT; y++) if (grid.isVisible(x, y, z)) actual.push(`${x * 16},${y * 16},${z * 16}`)
    expect(actual.sort()).toEqual(expected)
    return expected.length
  }
  return { grid, compare }
}

describe('OcclusionGrid', () => {
  it('reaches exactly the sections SectionOcclusionGraph reaches, for cameras inside, above, below and outside the world', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const rnd = random(seed)
      // negative and wrapping column coordinates included
      const centerX = seed % 3 === 0 ? -130 : seed * 7
      const centerZ = seed % 2 === 0 ? 125 : -seed
      const { compare } = build(4, centerX, centerZ, () => randomSet(rnd))
      let reached = 0
      for (let i = 0; i < 6; i++) {
        reached += compare(centerX + Math.floor(rnd() * 9) - 4, MIN_Y + Math.floor(rnd() * HEIGHT), centerZ + Math.floor(rnd() * 9) - 4)
      }
      reached += compare(centerX, 40, centerZ)
      reached += compare(centerX + 2, -10, centerZ - 1)
      compare(centerX + 20, 3, centerZ)
      expect(reached).toBeGreaterThan(200)
    }
  })

  it('rebuilds at once when a view opens, later when it only closes', () => {
    const { grid } = build(1, 0, 0, () => 0)
    grid.update(0, 4, 0, 1000)
    // the camera section and its 6 neighbours: a closed section is seen but not through
    expect(grid.visitedSections).toBe(7)
    expect(grid.isVisible(0, 6, 0)).toBe(false)

    grid.setSection(0, 5, 0, VISIBILITY_SET_ALL_TRUE)
    grid.update(0, 4, 0, 1016)
    expect(grid.isVisible(0, 6, 0)).toBe(true)

    grid.setSection(0, 5, 0, 0)
    grid.update(0, 4, 0, 1032)
    expect(grid.isVisible(0, 6, 0)).toBe(true)
    grid.update(0, 4, 0, 1300)
    expect(grid.isVisible(0, 6, 0)).toBe(false)
  })

  it('shows a new column before the next rebuild', () => {
    const { grid } = build(1, 0, 0, () => 0)
    grid.update(0, 4, 0, 1000)
    grid.addColumn(2, 0)
    grid.update(0, 4, 0, 1016)
    expect(grid.isVisible(2, 10, 0)).toBe(true)
  })

  it('turns itself off while two loaded columns share a cell or the world is too tall', () => {
    const { grid } = build(1, 0, 0, () => 0)
    expect(grid.usable).toBe(true)
    grid.addColumn(128, 0)
    expect(grid.usable).toBe(false)
    grid.removeColumn(128, 0)
    expect(grid.usable).toBe(true)
    grid.configure(0, 100)
    expect(grid.usable).toBe(false)
  })
})
