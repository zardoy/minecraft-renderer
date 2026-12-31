import { describe, expect, it } from 'vitest'
import { FrameClock } from '../frameClock'

/** The times of frames that take `refreshes[i]` refreshes each, and what the browser says about them. */
function run(clock: FrameClock, refreshes: number[], ms: number, error: (i: number) => number, start = 1000) {
  let real = start
  return refreshes.map((count, i) => {
    real += count * ms
    return { real, said: real + error(i), shown: clock.next(real + error(i)) }
  })
}
const steps = (frames: Array<{ shown: number }>) => frames.slice(1).map(({ shown }, i) => shown - frames[i]!.shown)
const every = (count: number, frames: number) => Array.from({ length: frames }, () => count)
/** In whole ms like Safari, whose frames came 14 to 21 ms after each other on an iPhone 14 Pro. */
const wobble = (i: number) => Math.round(2 * Math.sin(i * 2.4) * Math.cos(i * 0.7))

describe('frame clock', () => {
  it('does not touch times that are even already', () => {
    for (const { shown, real } of run(new FrameClock(), every(1, 200), 1000 / 60, () => 0)) expect(shown).toBeCloseTo(real, 6)
  })

  it('makes the times of Safari even', () => {
    const frames = run(new FrameClock(), every(1, 400), 1000 / 60, wobble).slice(100)
    for (const step of steps(frames)) expect(Math.abs(step - 1000 / 60)).toBeLessThan(0.5)
    for (const { shown, real } of frames) expect(Math.abs(shown - real)).toBeLessThan(2)
  })

  it('knows a frame that took two refreshes', () => {
    const refreshes = Array.from({ length: 400 }, (_, i) => (i % 7 === 3 ? 2 : 1))
    const frames = run(new FrameClock(), refreshes, 1000 / 60, wobble).slice(100)
    for (const [i, step] of steps(frames).entries()) expect(Math.abs(step - (refreshes[i + 101]! * 1000) / 60)).toBeLessThan(0.7)
  })

  it('follows another refresh rate and starts again after a pause', () => {
    const clock = new FrameClock()
    run(clock, every(1, 100), 1000 / 60, wobble)
    const fast = run(clock, every(1, 200), 1000 / 120, () => 0, 1000 + 100 * (1000 / 60)).slice(100)
    for (const { shown, real } of fast) expect(Math.abs(shown - real)).toBeLessThan(1)
    expect(clock.next(9000)).toBe(9000)
    expect(clock.next(9000)).toBe(9000)
  })

  it('never goes back', () => {
    const clock = new FrameClock()
    let last = 0
    let time = 0
    for (let i = 0; i < 2000; i++) {
      time += [4, 17, 33, 9, 16, 50, 1][(i * i) % 7]!
      const shown = clock.next(time)
      expect(shown).toBeGreaterThanOrEqual(last)
      expect(Math.abs(shown - time)).toBeLessThan(40)
      last = shown
    }
  })
})
