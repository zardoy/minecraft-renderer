import { describe, expect, it } from 'vitest'
import { GpuTimer } from '../gpuTimer'

const flush = async () => new Promise(resolve => setTimeout(resolve))

/** A timer whose phases take the given ms, frame after frame; `calls` records what was started. */
const setup = (supported: boolean, durations: number[][] = []) => {
  const calls: number[] = []
  let created = 0
  const createTimer = () => {
    const phase = created++
    let frame = 0
    return {
      begin: () => void calls.push(phase),
      end: async () => {
        const row = durations[frame++]
        return row ? { delta: row[phase]! } : null
      }
    }
  }
  const timer = new GpuTimer({ hasFeature: () => supported } as any, createTimer)
  const frame = (now: number) => {
    timer.beginFrame(now)
    timer.enter('world')
    timer.enter('overlay')
    timer.endFrame()
  }
  return { timer, calls, frame }
}

describe('GpuTimer', () => {
  it('averages the phases over the measured frames', async () => {
    const { timer, frame, calls } = setup(true, [
      [0.4, 4, 0.5],
      [0.2, 6, 0.5]
    ])
    expect(timer.request(1000)).toBeUndefined()
    frame(1008)
    frame(1016)
    await flush()
    expect(calls).toEqual([0, 1, 2, 0, 1, 2])
    const result = timer.request(1024)!
    expect(result.frames).toBe(2)
    expect(result.cullMs).toBeCloseTo(0.3)
    expect(result.worldMs).toBeCloseTo(5)
    expect(result.overlayMs).toBeCloseTo(0.5)
  })

  it('only measures while someone asks, and forgets old results after', async () => {
    const { timer, frame, calls } = setup(true, [[1, 1, 1]])
    frame(1000)
    expect(calls).toEqual([])
    timer.request(1000)
    frame(1016)
    await flush()
    expect(calls).toHaveLength(3)
    frame(10_000)
    expect(calls).toHaveLength(3)
    expect(timer.request(10_000)).toBeUndefined()
  })

  it('skips frames without a result, and stops starting new ones while the GPU is behind', async () => {
    const { timer, frame, calls } = setup(true)
    timer.request(1000)
    for (let i = 0; i < 20; i++) frame(1001)
    expect(calls).toHaveLength(6 * 3)
    await flush()
    expect(timer.request(1002)).toBeUndefined()
    frame(1003)
    expect(calls).toHaveLength(7 * 3)
  })

  it('never measures without the timestamp-query feature', () => {
    const { timer, frame, calls } = setup(false)
    timer.request(1000)
    frame(1016)
    expect(calls).toEqual([])
  })
})
