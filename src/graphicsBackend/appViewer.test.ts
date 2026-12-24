import { describe, expect, it, vi } from 'vitest'
import { AppViewer } from './appViewer'
import type { GraphicsBackend, GraphicsBackendLoader } from './types'

// these load the block atlases and the default skin on import; nothing here needs them
vi.mock('../resourcesManager', () => ({ ResourcesManager: class {} }))
vi.mock('../lib/utils/skins', () => ({}))

/** A loader that finishes when told to, like one that starts a worker. */
const slowLoader = (id: string) => {
  const backend = { id, disconnect: vi.fn(), startMenuBackground: vi.fn() } as unknown as GraphicsBackend & { disconnect: ReturnType<typeof vi.fn> }
  const pending = Promise.withResolvers<GraphicsBackend>()
  const start = vi.fn(async () => pending.promise)
  return { loader: Object.assign(start, { id }) as unknown as GraphicsBackendLoader, start, backend, finish: () => pending.resolve(backend) }
}
const settle = async () => new Promise(resolve => setTimeout(resolve, 0))

describe('AppViewer.loadBackend', () => {
  it('keeps the backend asked for last when an earlier load finishes after it', async () => {
    const viewer = new AppViewer({}, {} as any)
    const [slow, wanted] = [slowLoader('slow'), slowLoader('wanted')]
    const first = viewer.loadBackend(slow.loader)
    await settle()
    const second = viewer.loadBackend(wanted.loader)
    await settle()
    wanted.finish()
    await second
    slow.finish()
    await first
    expect(viewer.backend).toBe(wanted.backend)
    expect(slow.backend.disconnect).toHaveBeenCalledOnce()
    expect(wanted.backend.disconnect).not.toHaveBeenCalled()
  })

  it('does not start the old backend again when the renderer is switched (resetBackend, then another loader)', async () => {
    const viewer = new AppViewer({}, {} as any)
    const [old, wanted] = [slowLoader('old'), slowLoader('wanted')]
    old.finish()
    wanted.finish()
    await viewer.loadBackend(old.loader)
    viewer.resetBackend(true)
    await viewer.loadBackend(wanted.loader)
    await settle()
    expect(viewer.backend).toBe(wanted.backend)
    expect(old.start).toHaveBeenCalledOnce()
  })

  it('drops a backend that finishes loading after a disconnect', async () => {
    const viewer = new AppViewer({}, {} as any)
    const late = slowLoader('late')
    const load = viewer.loadBackend(late.loader)
    await settle()
    viewer.disconnectBackend(true)
    late.finish()
    await load
    expect(viewer.backend).toBeUndefined()
    expect(late.backend.disconnect).toHaveBeenCalledOnce()
  })
})
