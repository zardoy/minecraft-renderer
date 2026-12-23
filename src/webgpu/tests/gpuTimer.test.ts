import { describe, expect, it } from 'vitest'
import { GpuTimer, summarizeTimestamps } from '../gpuTimer'

describe('summarizeTimestamps', () => {
  it('averages per frame: every compute pass is culling, the first render is the world, later ones the overlay', () => {
    const compute: Array<[string, number]> = [
      ['c:1:5:f10', 0.1],
      ['c:2:6:f10', 0.3],
      ['c:1:5:f11', 0.2],
      ['c:2:6:f11', 0.2]
    ]
    const render: Array<[string, number]> = [
      ['r:1:1:f10', 4],
      ['r:2:2:f10', 0.5],
      ['r:1:1:f11', 6],
      ['r:2:2:f11', 0.5]
    ]
    const result = summarizeTimestamps(compute, render)!
    expect(result.frames).toBe(2)
    expect(result.cullMs).toBeCloseTo(0.4)
    expect(result.worldMs).toBeCloseTo(5)
    expect(result.overlayMs).toBeCloseTo(0.5)
  })

  it('has no result without frames', () => {
    expect(summarizeTimestamps([], [])).toBeUndefined()
  })
})

describe('GpuTimer', () => {
  const fakeRenderer = (supported: boolean) => ({
    backend: { trackTimestamp: true, timestampQueryPool: { render: null, compute: null } },
    hasFeature: () => supported
  })

  it('only tracks while someone asks for timings', () => {
    const renderer = fakeRenderer(true)
    const timer = new GpuTimer(renderer as any)
    timer.beginFrame(1000)
    expect(renderer.backend.trackTimestamp).toBe(false)
    timer.request(1000)
    timer.beginFrame(1016)
    expect(renderer.backend.trackTimestamp).toBe(true)
    timer.beginFrame(10_000)
    expect(renderer.backend.trackTimestamp).toBe(false)
  })

  it('never tracks without the timestamp-query feature', () => {
    const renderer = fakeRenderer(false)
    const timer = new GpuTimer(renderer as any)
    timer.request(1000)
    timer.beginFrame(1016)
    expect(renderer.backend.trackTimestamp).toBe(false)
  })
})
