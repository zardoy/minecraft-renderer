import { describe, expect, it, vi } from 'vitest'
import { WorldView } from './worldView'

vi.mock('../world-mesher/packColumn', () => ({ packColumn: () => new Uint32Array(1) }))

const column = () => ({ minY: 0, worldHeight: 256 })
function setup(getColumnAt = vi.fn(async () => column())) {
  const view = new WorldView({ getColumnAt, setBlockStateId: vi.fn() }, 4)
  view.loadedChunks = { '0,0': true, '16,0': true }
  return { view, getColumnAt }
}

describe('WorldView.reloadColumnGeometry', () => {
  it('takes every column off the screen and sends it again', async () => {
    const { view } = setup()
    const unload = vi.fn()
    const load = vi.fn()
    view.on('unloadChunk', unload)
    view.on('loadChunk', load)
    await view.reloadColumnGeometry()
    expect(view.loadedChunks).toEqual({ '0,0': true, '16,0': true })
    expect(unload.mock.calls.map(([data]) => data)).toEqual([
      { x: 0, z: 0 },
      { x: 16, z: 0 }
    ])
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('does not resurrect a column unloaded during an asynchronous fetch', async () => {
    let resolve!: (value: ReturnType<typeof column>) => void
    const pending = new Promise<ReturnType<typeof column>>(r => {
      resolve = r
    })
    const { view } = setup(vi.fn(() => pending))
    view.loadedChunks = { '0,0': true }
    const load = vi.fn()
    view.on('loadChunk', load)
    const reload = view.reloadColumnGeometry()
    expect(view.reloadColumnGeometry()).toBe(reload)
    view.unloadChunk({ x: 0, z: 0 })
    resolve(column())
    await reload
    expect(load).not.toHaveBeenCalled()
    expect(view.loadedChunks['0,0']).toBeUndefined()
  })

  it('cleans up failed columns and continues loading the rest', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const get = vi.fn().mockRejectedValueOnce(new Error('fetch failed')).mockResolvedValue(column())
      const { view } = setup(get)
      const load = vi.fn()
      view.on('loadChunk', load)
      await view.reloadColumnGeometry()
      expect(view.loadedChunks).toEqual({ '16,0': true })
      expect(load).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledOnce()
    } finally {
      error.mockRestore()
    }
  })

  it('truly unloads columns outside the current range or missing from the world', async () => {
    const { view } = setup(vi.fn(async () => null) as any)
    view.loadedChunks['160,0'] = true
    await view.reloadColumnGeometry()
    expect(view.loadedChunks).toEqual({})
  })
})
