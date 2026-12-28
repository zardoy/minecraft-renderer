import { EventEmitter } from 'events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SectionFadeGPU } from '../../sectionFadeGPU'
import type { FarLandGPU } from '../farLandGPU'
import { FarLandLayer } from '../farLandLayer'
import { FarLandTiles } from '../farLandTiles'
import { MadeUpLand } from '../madeUpLand'

afterEach(() => vi.restoreAllMocks())

function setup(config: { farLandDistance: number; cardinalLight: string } = { farLandDistance: 20, cardinalLight: 'default' }) {
  let now = performance.now()
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const fade = new SectionFadeGPU()
  let gpu: FarLandGPU | undefined
  const world = {
    documentRenderer: {
      fade,
      setFarLand(on: boolean) {
        gpu = on ? ({ tiles: new FarLandTiles({ write() {} }), uniforms: { worldMinY: { value: 0 } } } as unknown as FarLandGPU) : undefined
        return gpu
      }
    },
    worldRendererConfig: config,
    cameraWorldPos: { x: 8, y: 70, z: 8 },
    finishedChunks: {} as Record<string, boolean>,
    sectionsWaiting: new Map<string, number>(),
    renderUpdateEmitter: new EventEmitter(),
    onWorldSwitched: [] as Array<() => void>,
    worldMinYRender: 0,
    worldMaxYRender: 64,
    getSectionHeight: () => 16,
    skyboxRenderer: { landDistance: 0 }
  }
  const layer = new FarLandLayer(world as unknown as ConstructorParameters<typeof FarLandLayer>[0])
  const isDrawn = (cx: number, cz: number) => {
    const { records, count } = gpu!.tiles
    for (let i = 0; i < count; i++) {
      const [tx, tz, level, , mask] = records.subarray(i * 8) as unknown as [number, number, number, number, number]
      if (cx >> level !== tx || cz >> level !== tz) continue
      const side = (1 << level) - 1
      if ((mask >> ((cx & side) + ((cz & side) << level))) & 1) return true
    }
    return false
  }
  /** The frames of this many milliseconds. */
  const run = (ms: number) => {
    for (const end = now + ms; now < end; now += 16) {
      fade.sync({ futuristicReveal: false, chunkFadeMs: 750 }, 0, now)
      layer.update(now, 0.016)
    }
  }
  /** `meshed`: the sections that got a mesh; the chunk is reported as finished either way. */
  const finish = (key: string, meshed = [0, 16, 32, 48]) => {
    for (const y of meshed) layer.realSectionMeshed(key.replace(',', `,${y},`))
    world.finishedChunks[key] = true
    world.renderUpdateEmitter.emit('chunkFinished', key)
  }
  return {
    finish,
    world,
    layer,
    fade,
    isDrawn,
    run,
    get now() {
      return now
    },
    get gpu() {
      return gpu
    }
  }
}

describe('FarLandLayer', () => {
  it('has no buffers while it is off, without a source and in the Nether', () => {
    const off = setup({ farLandDistance: 0, cardinalLight: 'default' })
    off.layer.setSource(new MadeUpLand(off.layer))
    off.run(50)
    expect(off.gpu).toBeUndefined()

    const on = setup()
    on.run(50)
    expect(on.gpu).toBeUndefined()
    on.layer.setSource(new MadeUpLand(on.layer))
    on.run(50)
    expect(on.gpu).toBeDefined()
    on.world.worldRendererConfig.cardinalLight = 'nether'
    on.run(50)
    expect(on.gpu).toBeUndefined()
    expect(on.world.skyboxRenderer.landDistance).toBe(0)
  })

  it('keeps a far chunk until the real one has faded in, and brings it back in the frame it is gone', () => {
    const test = setup()
    test.layer.setSource(new MadeUpLand(test.layer))
    test.run(1000)
    expect(test.isDrawn(2, 3)).toBe(true)

    test.fade.sectionShown('32,16,48', test.now)
    test.run(200)
    test.finish('32,48')
    test.run(400)
    expect(test.isDrawn(2, 3)).toBe(true)
    test.run(200)
    expect(test.isDrawn(2, 3)).toBe(false)
    expect(test.isDrawn(3, 3)).toBe(true)

    delete test.world.finishedChunks['32,48']
    test.layer.realChunkRemoved(32, 48)
    test.run(16)
    expect(test.isDrawn(2, 3)).toBe(true)
  })

  it('keeps a far chunk while a chunk that counts as finished has no blocks on screen yet', () => {
    const test = setup()
    test.layer.setSource(new MadeUpLand(test.layer))
    test.run(500)
    // the mesher answered the requests from before it had the chunk
    test.finish('32,48', [])
    test.run(500)
    expect(test.isDrawn(2, 3)).toBe(true)
    test.finish('32,48', [0, 16, 32])
    test.run(100)
    expect(test.isDrawn(2, 3)).toBe(true)
    test.finish('32,48', [48])
    test.run(100)
    expect(test.isDrawn(2, 3)).toBe(false)
  })

  it('does not wait forever for a section that never gets its mesh', () => {
    const test = setup()
    test.layer.setSource(new MadeUpLand(test.layer))
    test.run(500)
    test.finish('32,48', [0, 16, 48])
    test.run(2000)
    expect(test.isDrawn(2, 3)).toBe(true)
    test.run(1500)
    expect(test.isDrawn(2, 3)).toBe(false)
  })

  it('keeps a far chunk however long a busy mesher takes', () => {
    const test = setup()
    test.layer.setSource(new MadeUpLand(test.layer))
    test.run(500)
    test.finish('32,48', [])
    test.run(20_000)
    expect(test.isDrawn(2, 3)).toBe(true)
    // the first mesh is there, the others are still being made
    for (const y of [16, 32, 48]) test.world.sectionsWaiting.set(`32,${y},48`, 1)
    test.finish('32,48', [0])
    test.run(20_000)
    expect(test.isDrawn(2, 3)).toBe(true)
    test.world.sectionsWaiting.clear()
    // nothing asked for, but they keep coming
    for (const y of [16, 32]) {
      test.finish('32,48', [y])
      test.run(2500)
      expect(test.isDrawn(2, 3)).toBe(true)
    }
    test.finish('32,48', [48])
    test.run(50)
    expect(test.isDrawn(2, 3)).toBe(false)
  })

  it('knows the real chunks when it is switched on later', () => {
    const test = setup({ farLandDistance: 0, cardinalLight: 'default' })
    test.layer.setSource(new MadeUpLand(test.layer))
    test.finish('32,48')
    test.run(50)
    test.world.worldRendererConfig.farLandDistance = 20
    test.run(1000)
    expect(test.isDrawn(2, 3)).toBe(false)
    expect(test.isDrawn(3, 3)).toBe(true)
  })

  it('ignores answers after it is gone', () => {
    const test = setup()
    let answer = () => {}
    test.layer.setSource({
      request(chunks) {
        answer = () => new MadeUpLand(test.layer).request(chunks)
      }
    })
    test.run(50)
    test.layer.dispose()
    expect(test.gpu).toBeUndefined()
    answer()
    test.run(50)
    expect(test.gpu).toBeUndefined()
  })

  it('moves the fog out only as far as the land is complete', () => {
    const test = setup()
    test.layer.setSource({
      request(chunks) {
        const known: number[] = []
        for (let i = 0; i < chunks.length; i += 2) if (chunks[i]! < 12) known.push(chunks[i]!, chunks[i + 1]!)
        new MadeUpLand(test.layer).request(Int32Array.from(known))
      }
    })
    test.run(12_000)
    expect(test.world.skyboxRenderer.landDistance).toBeGreaterThan(180)
    expect(test.world.skyboxRenderer.landDistance).toBeLessThanOrEqual(12 * 16 - 8)
  })
})
