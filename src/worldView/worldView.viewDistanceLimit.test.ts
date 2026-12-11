import { describe, expect, it, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { WorldView } from './worldView'

const createView = () => {
  const world = { getColumnAt: () => null, setBlockStateId: vi.fn() }
  const view = new WorldView(world, 3, new Vec3(8, 64, 8))
  const distances: number[] = []
  const unloads: string[] = []
  view.on('renderDistance', d => distances.push(d))
  view.on('unloadChunk', ({ x, z }) => unloads.push(`${x},${z}`))
  return { view, distances, unloads }
}

describe('WorldView view distance limit (adaptive pacing)', () => {
  it('shows the lower of the requested distance and the limit, and drops the columns beyond it', async () => {
    const { view, distances, unloads } = createView()
    view.updateViewDistance(3)
    view.loadedChunks['48,0'] = true // 3 chunks away
    view.loadedChunks['16,0'] = true // 1 chunk away

    view.setViewDistanceLimit(2)
    expect(view.viewDistance).toBe(2)
    await Promise.resolve()
    expect(unloads).toEqual(['48,0'])

    // the player changes the setting while limited: still at most the limit
    view.updateViewDistance(5)
    expect(view.viewDistance).toBe(2)
    expect(view.requestedViewDistance).toBe(5)

    // limit lifted: back to what the player asked for
    view.setViewDistanceLimit(0)
    expect(view.viewDistance).toBe(5)
    expect(distances).toEqual([3, 2, 2, 5])
  })

  it('a limit at or above the requested distance changes nothing', () => {
    const { view, distances, unloads } = createView()
    view.updateViewDistance(2)
    view.setViewDistanceLimit(4)
    expect(view.viewDistance).toBe(2)
    expect(distances).toEqual([2, 2])
    expect(unloads).toEqual([])
  })
})
