import { describe, expect, it } from 'vitest'
import { FrameLimiter } from './frameLimiter'

/** rendered frame gaps for `seconds` of vsyncs at `hz` with ±`jitterMs` noise */
const run = (hz: number, limit: number | undefined, jitterMs = 0.4, seconds = 10) => {
  const limiter = new FrameLimiter()
  let seed = 3
  const rand = () => (seed = (seed * 1_103_515_245 + 12_345) & 0x7f_ff_ff_ff) / 0x7f_ff_ff_ff
  const gaps: number[] = []
  let last: number | undefined
  const vsync = 1000 / hz
  for (let i = 1; i <= hz * seconds; i++) {
    const t = i * vsync + (rand() * 2 - 1) * jitterMs
    if (!limiter.shouldRender(t, limit)) continue
    if (last !== undefined) gaps.push(t - last)
    last = t
  }
  const fps = (gaps.length + 1) / seconds
  return { fps, maxGap: Math.max(...gaps) }
}

describe('FrameLimiter', () => {
  it('renders every vsync of a 60 Hz screen with the limit at 60 despite jitter', () => {
    const r = run(60, 60, 0.6)
    expect(r.fps).toBeGreaterThan(59)
    expect(r.maxGap).toBeLessThan(20)
  })

  it('caps 90 and 120 Hz screens at about 60 FPS', () => {
    for (const hz of [90, 120]) {
      const r = run(hz, 60)
      expect(r.fps).toBeGreaterThan(57)
      expect(r.fps).toBeLessThan(63)
    }
  })

  it('caps at 30 on a 60 Hz screen and does not limit without a limit', () => {
    expect(run(60, 30).fps).toBeCloseTo(30, 0)
    expect(run(90, undefined).fps).toBeCloseTo(90, 0)
  })

  it('does not render a burst after a stall', () => {
    const limiter = new FrameLimiter()
    expect(limiter.shouldRender(0, 60)).toBe(true)
    expect(limiter.shouldRender(16.7, 60)).toBe(true)
    // 500 ms stall: one frame, then the normal pace again
    expect(limiter.shouldRender(516.7, 60)).toBe(true)
    expect(limiter.shouldRender(520, 60)).toBe(false)
    expect(limiter.shouldRender(533.4, 60)).toBe(true)
  })
})
