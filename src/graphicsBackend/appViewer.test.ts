import { describe, expect, it, vi } from 'vitest'
import { AppViewer } from './appViewer'
import type { GraphicsBackend, GraphicsBackendLoader } from './types'
import { deepPrepareForTransfer, restoreTransferred } from '../lib/workerProxy'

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

  it('leaves out blocks behind others where that pays off, but not on phones', () => {
    const depthCulling = (options = {}) => new AppViewer(options, {} as any).inWorldRenderingConfig.depthCulling
    expect(depthCulling()).toBe('auto')
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }), location: { search: '' } })
    try {
      expect(depthCulling()).toBe('off')
      expect(depthCulling({ rendererConfig: { depthCulling: 'on' } })).toBe('on')
    } finally {
      vi.unstubAllGlobals()
    }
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

describe('AppViewer.onGraphicsLost', () => {
  it('tells the app when the renderer of the running world cannot draw any more, and not about older ones', async () => {
    const viewer = new AppViewer({}, {} as any)
    const lost = vi.fn()
    viewer.onGraphicsLost = lost
    await viewer.startWorld({} as any, 4)
    const before = viewer.rendererState
    before.graphicsLost = 'driver reset'
    await settle()
    expect(lost.mock.calls).toEqual([['driver reset']])

    viewer.disconnectBackend(true)
    await viewer.startWorld({} as any, 4)
    before.graphicsLost = 'again'
    await settle()
    expect(lost).toHaveBeenCalledOnce()
    viewer.rendererState.graphicsLost = 'again'
    await settle()
    expect(lost).toHaveBeenCalledTimes(2)
  })
})

describe('AppViewer.config', () => {
  it('sends later changes to a renderer in a worker', async () => {
    const viewer = new AppViewer({ config: { menuBackground: { panorama: true } as any } }, {} as any)
    const { port1, port2 } = new MessageChannel()
    port1.start()
    port2.start()
    // what the page hands to the worker, and what the worker makes of it
    const sent = structuredClone(deepPrepareForTransfer({ config: viewer.config }, port1 as unknown as Worker))
    const { config } = restoreTransferred(sent, [], port2 as unknown as Worker)
    expect(config).toMatchObject({ maxPixelRatio: 2, adaptiveResolution: true, menuBackground: { panorama: true } })

    viewer.config.fpsLimit = 30
    viewer.config.adaptiveResolution = false
    await vi.waitFor(() => expect(config).toMatchObject({ fpsLimit: 30, adaptiveResolution: false }))
    viewer.config.fpsLimit = undefined
    await vi.waitFor(() => expect(config.fpsLimit).toBeUndefined())
    port1.close()
    port2.close()
  })
})
