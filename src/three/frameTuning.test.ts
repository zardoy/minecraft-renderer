import { describe, expect, it, vi } from 'vitest'
import { defaultGraphicsBackendConfig, getDefaultRendererState } from '../graphicsBackend/config'
import type { GraphicsBackendConfig } from '../graphicsBackend/types'
import { FrameTuning, startWorldTuning } from './frameTuning'

const setup = (overrides: Partial<GraphicsBackendConfig> = {}) => {
  const config: GraphicsBackendConfig = { ...defaultGraphicsBackendConfig, ...overrides }
  return { config, tuning: new FrameTuning(() => config) }
}

/** Runs animation frames; `cpuMs` of work in each. Returns how many were drawn. */
const run = (tuning: FrameTuning, state: { now: number }, seconds: number, intervalMs: number, cpuMs = 3, devicePixelRatio = 3) => {
  let drawn = 0
  const frames = Math.round((seconds * 1000) / intervalMs)
  for (let i = 0; i < frames; i++) {
    state.now += intervalMs
    if (!tuning.shouldRender(state.now)) continue
    drawn++
    tuning.beginFrame(state.now)
    tuning.endFrame(state.now + cpuMs, tuning.basePixelRatio(devicePixelRatio))
  }
  return drawn
}

describe('FrameTuning', () => {
  it('follows the resolution option', () => {
    const { config, tuning } = setup()
    const ratio = () => tuning.pixelRatio(tuning.basePixelRatio(3))
    expect(ratio()).toBe(2)
    config.maxPixelRatio = 1.5
    expect(ratio()).toBe(1.5)
    config.maxPixelRatio = 0 // native
    expect(ratio()).toBe(3)
    config.maxPixelRatio = 2
    expect(tuning.pixelRatio(tuning.basePixelRatio(1))).toBe(1)
  })

  it('draws at the frame limit, and every frame without one', () => {
    const { config, tuning } = setup({ fpsLimit: 30 })
    const state = { now: 1000 }
    expect(run(tuning, state, 2, 1000 / 60)).toBeCloseTo(60, -1)
    config.fpsLimit = undefined
    expect(run(tuning, state, 2, 1000 / 60)).toBe(120)
  })

  it('lowers the pixel ratio for a slow GPU and goes back to full once the option is fixed', () => {
    const { config, tuning } = setup()
    run(tuning, { now: 1000 }, 20, 33.3)
    expect(tuning.pixelRatio(2)).toBeLessThan(2)
    config.adaptiveResolution = false
    expect(tuning.pixelRatio(2)).toBe(2)
    expect(tuning.resolutionScale).toBe(1)
  })

  it('a 30 FPS limit is no slow GPU', () => {
    const { tuning } = setup({ fpsLimit: 30 })
    run(tuning, { now: 1000 }, 20, 1000 / 60)
    expect(tuning.pixelRatio(2)).toBe(2)
  })

  it('asks for the GPU time only while frames are slow, and believes it', () => {
    const { tuning } = setup()
    const gpuMs = vi.fn((): number | null => 6)
    tuning.gpuMs = gpuMs
    const state = { now: 1000 }
    run(tuning, state, 5, 1000 / 60)
    expect(gpuMs).not.toHaveBeenCalled()
    run(tuning, state, 20, 33.3)
    expect(gpuMs).toHaveBeenCalled()
    expect(tuning.pixelRatio(2)).toBe(2)
    gpuMs.mockReturnValue(28)
    run(tuning, state, 20, 33.3)
    expect(tuning.pixelRatio(2)).toBeLessThan(2)
  })

  it('a pause is not a slow frame', () => {
    const { tuning } = setup({ adaptiveResolution: false, adaptivePacing: true })
    tuning.viewDistance = () => 4
    const onFrame = vi.spyOn(tuning.pacing, 'onFrame')
    const state = { now: 1000 }
    run(tuning, state, 1, 16)
    tuning.skipFrame()
    state.now += 60_000
    onFrame.mockClear()
    run(tuning, state, 0.032, 16)
    expect(onFrame).toHaveBeenCalledTimes(1)
    expect(onFrame.mock.calls[0]![1]).toBeCloseTo(16)
  })

  it('gives the render distance and the frame rate back when Auto smoothness is switched off', () => {
    const { config, tuning } = setup({ adaptiveResolution: false, adaptivePacing: true })
    const onPacingChange = vi.fn()
    tuning.viewDistance = () => 3
    tuning.onPacingChange = onPacingChange
    const state = { now: 1000 }
    run(tuning, state, 1, 16)
    tuning.pacing.viewDistanceLimit = 3
    tuning.pacing.frameCap = 60
    config.adaptivePacing = false
    run(tuning, state, 0.1, 16)
    expect(onPacingChange).toHaveBeenCalledTimes(1)
    expect(onPacingChange.mock.calls[0]![0]).toMatchObject({ viewDistanceLimit: undefined, frameCap: undefined })
    expect(tuning.statusText(2)).toContain('no cap')
  })

  it('starts below full resolution on a weak GPU, unless the resolution is fixed', () => {
    const auto = setup().tuning
    auto.startBelowFullResolution()
    expect(auto.pixelRatio(2)).toBeCloseTo(1.2)
    const fixed = setup({ adaptiveResolution: false }).tuning
    fixed.startBelowFullResolution()
    expect(fixed.pixelRatio(2)).toBe(2)
  })
})

describe('startWorldTuning', () => {
  it('passes the render distance limit on, and clears it on a world switch', () => {
    vi.useFakeTimers()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const { tuning } = setup({ adaptivePacing: true, adaptiveResolution: false })
      const { reactive, nonReactive } = getDefaultRendererState()
      const world = { viewDistance: 4, onWorldSwitched: [] as Array<() => void> }
      const stop = startWorldTuning(
        tuning,
        world,
        { rendererState: reactive, nonReactiveState: nonReactive },
        () => 'status',
        () => true
      )
      const state = { now: performance.now() }
      // smooth frames with a 70 ms hitch every second
      for (let second = 0; second < 60; second++) {
        run(tuning, state, 0.9, 16)
        run(tuning, state, 0.07, 70)
      }
      expect(reactive.world.viewDistanceLimit).toBe(3)
      for (const fn of world.onWorldSwitched) fn()
      expect(reactive.world.viewDistanceLimit).toBe(0)
      vi.advanceTimersByTime(600)
      expect(nonReactive.world.pacingInfo).toBe('status')
      stop()
      expect(vi.getTimerCount()).toBe(0)
      expect(tuning.viewDistance).toBeUndefined()
    } finally {
      log.mockRestore()
      vi.useRealTimers()
    }
  })
})
