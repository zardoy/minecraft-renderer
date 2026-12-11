import { describe, expect, it } from 'vitest'
import { AdaptivePacing, type AdaptivePacingChange } from './adaptivePacing'

/**
 * Feeds `seconds` of frames: `fps` regular frames, plus a hitch (a frame of `hitchMs`) every `1 / hitchesPerMin` minutes.
 * `viewDistance()` gives the distance the renderer shows (follows the pacing's limit, like the real renderer).
 */
function play(
  pacing: AdaptivePacing,
  state: { now: number; requested: number },
  seconds: number,
  fps: number,
  hitchesPerMin: (viewDistance: number) => number,
  hitchMs = 120
) {
  const changes: AdaptivePacingChange[] = []
  const end = state.now + seconds * 1000
  let nextHitch = state.now
  while (state.now < end) {
    const viewDistance = pacing.viewDistanceLimit === undefined ? state.requested : Math.min(state.requested, pacing.viewDistanceLimit)
    const rate = hitchesPerMin(viewDistance)
    let gap = 1000 / (pacing.frameCap ? Math.min(fps, pacing.frameCap) : fps)
    if (rate > 0 && state.now >= nextHitch) {
      gap = hitchMs
      nextHitch = state.now + 60_000 / rate
    }
    state.now += gap
    const change = pacing.onFrame(state.now, gap, viewDistance)
    if (change) changes.push(change)
  }
  return changes
}

describe('AdaptivePacing', () => {
  it('does nothing while play is smooth', () => {
    const pacing = new AdaptivePacing()
    const state = { now: 0, requested: 3 }
    pacing.reset(0)
    expect(play(pacing, state, 120, 60, () => 1)).toEqual([])
  })

  it('lowers the render distance while hitches stay frequent, down to the minimum, then raises it back when smooth', () => {
    const pacing = new AdaptivePacing()
    const state = { now: 0, requested: 4 }
    pacing.reset(0)
    // 30 hitches per minute at any distance above 2
    const lowered = play(pacing, state, 75, 55, vd => (vd > 2 ? 30 : 1))
    expect(lowered.map(c => c.viewDistanceLimit)).toEqual([3, 2])
    expect(pacing.viewDistanceLimit).toBe(2)
    // never below the minimum
    play(pacing, state, 60, 55, () => 30)
    expect(pacing.viewDistanceLimit).toBe(2)
    // smooth from now on at every distance: back up to the requested one
    const raised = play(pacing, state, 300, 60, () => 0)
    expect(raised.map(c => c.viewDistanceLimit)).toEqual([3, undefined])
  })

  it('keeps a distance blocked after a raise that brought the hitches back', () => {
    const pacing = new AdaptivePacing()
    const state = { now: 0, requested: 3 }
    pacing.reset(0)
    // distance 3 hitches, 2 is smooth
    const changes = play(pacing, state, 6 * 60, 58, vd => (vd >= 3 ? 30 : 0))
    const raises = changes.filter(c => c.viewDistanceLimit === undefined)
    // one raise to 3, undone, then held at 2 for the rest (the hold is 5 minutes)
    expect(raises).toHaveLength(1)
    expect(changes.at(-1)!.viewDistanceLimit).toBe(2)
    expect(changes.at(-1)!.reason).toContain('raise failed')
  })

  it('caps at 60 only when running faster than that while hitching', () => {
    const smoothFast = new AdaptivePacing()
    smoothFast.reset(0)
    play(smoothFast, { now: 0, requested: 3 }, 60, 90, () => 2)
    expect(smoothFast.frameCap).toBeUndefined()

    const hitchyFast = new AdaptivePacing()
    hitchyFast.reset(0)
    const changes = play(hitchyFast, { now: 0, requested: 3 }, 60, 90, () => 10)
    expect(changes[0]!.frameCap).toBe(60)
    expect(changes[0]!.viewDistanceLimit).toBeUndefined()

    const hitchy60 = new AdaptivePacing()
    hitchy60.reset(0)
    play(hitchy60, { now: 0, requested: 3 }, 60, 59, () => 10)
    expect(hitchy60.frameCap).toBeUndefined()
  })

  it('ignores the first seconds after a reset and long gaps (hidden page)', () => {
    const pacing = new AdaptivePacing()
    const state = { now: 0, requested: 3 }
    pacing.reset(0)
    // heavy hitching only during the grace time
    expect(play(pacing, state, 14, 50, () => 120)).toEqual([])
    // a 10 s gap (tab in the background) is not a hitch
    state.now += 10_000
    expect(pacing.onFrame(state.now, 10_000, 3)).toBeUndefined()
    expect(play(pacing, state, 30, 60, () => 0)).toEqual([])
  })

  it('leaves a GPU-bound device to Auto resolution: no render distance step when the median frame is slow', () => {
    const pacing = new AdaptivePacing()
    pacing.reset(0)
    // 40 FPS median (25 ms) with frequent hitches: the GPU is the limit
    const changes = play(pacing, { now: 0, requested: 3 }, 90, 40, () => 30)
    expect(changes).toEqual([])
    expect(pacing.status(90_000).gpuBound).toBe(true)
  })

  it('releases the 60 FPS cap once play stays smooth', () => {
    const pacing = new AdaptivePacing()
    const state = { now: 0, requested: 3 }
    pacing.reset(0)
    play(pacing, state, 60, 90, () => 10)
    expect(pacing.frameCap).toBe(60)
    const changes = play(pacing, state, 120, 90, () => 0)
    expect(changes.at(-1)!.frameCap).toBeUndefined()
    expect(pacing.frameCap).toBeUndefined()
  })

  it('ignores frames paced on purpose: a 20 FPS background limit after fast frames does not cap', () => {
    const pacing = new AdaptivePacing()
    const state = { now: 0, requested: 3 }
    pacing.reset(0)
    // 170 Hz play, then the window loses focus: 20 FPS background frames (50+ ms each), which the renderer holds instead of judging
    play(pacing, state, 30, 170, () => 0)
    for (let i = 0; i < 200; i++) {
      state.now += 55
      pacing.hold(state.now)
    }
    // focus back: smooth again
    const changes = play(pacing, state, 60, 170, () => 0)
    expect(changes).toEqual([])
    expect(pacing.frameCap).toBeUndefined()
  })
})
