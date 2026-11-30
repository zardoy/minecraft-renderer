/**
 * Adaptive pacing: keeps play smooth on devices that stutter, by measuring hitches (frames over 50 ms) and
 * - capping the frame rate at 60 when the renderer runs faster than that while hitching (on a 90 / 120 Hz screen, or a render worker
 *   whose frames are not tied to the display, the extra frames compete with chunk meshing and lighting and make the pacing uneven),
 * - lowering the render distance one step at a time while hitches stay frequent, and raising it back when play stays smooth.
 *
 * Measured on a Mali-G57 phone (replay of a real walk, 60 FPS cap): render distance 3 had ~30 frames over 50 ms per minute, 2 had 2.
 * What players feel are hitches, not the average frame rate, so every decision is made on hitches per minute.
 *
 * Decisions are spaced out: a change reloads columns (which hitches by itself), so nothing is judged for `graceMs` after a change or a
 * world start. A raise that brings the hitches back is undone and that distance is not tried again for `ceilingHoldMs`.
 */

export interface AdaptivePacingOptions {
  /** a frame longer than this is a hitch */
  hitchMs?: number
  /** longer gaps are a hidden page or a paused game, not a hitch */
  ignoreGapsOverMs?: number
  /** no decision for this long after a change or a reset (columns reload) */
  graceMs?: number
  /** span the lowering and capping decisions look at */
  lowerSpanMs?: number
  /** hitches per minute over `lowerSpanMs` that lower the render distance */
  lowerHitchesPerMin?: number
  /** hitches per minute over `lowerSpanMs` that turn the 60 FPS cap on (when running faster than `capAboveFps`) */
  capHitchesPerMin?: number
  /** the cap only matters when the renderer runs faster than this */
  capAboveFps?: number
  /** span the raising decision looks at */
  raiseSpanMs?: number
  /** hitches per minute over `raiseSpanMs` below which the render distance goes back up */
  raiseHitchesPerMin?: number
  /** a lowering this soon after a raise means the raise failed */
  failedRaiseMs?: number
  /** how long a failed raise blocks that distance */
  ceilingHoldMs?: number
  /** never lower the render distance below this */
  minViewDistance?: number
  /**
   * a median frame slower than this means the GPU is the limit (Auto resolution lowers the pixel ratio for that): the render distance
   * is only lowered for hitches on top of healthy frames (chunk meshing, lighting: CPU work)
   */
  gpuBoundMedianMs?: number
}

const DEFAULTS: Required<AdaptivePacingOptions> = {
  hitchMs: 50,
  ignoreGapsOverMs: 3000,
  graceMs: 15_000,
  lowerSpanMs: 20_000,
  lowerHitchesPerMin: 15,
  capHitchesPerMin: 6,
  capAboveFps: 63,
  raiseSpanMs: 60_000,
  raiseHitchesPerMin: 3,
  failedRaiseMs: 45_000,
  ceilingHoldMs: 5 * 60_000,
  minViewDistance: 2,
  gpuBoundMedianMs: 20
}

export interface AdaptivePacingChange {
  frameCap: number | undefined
  viewDistanceLimit: number | undefined
  reason: string
}

export class AdaptivePacing {
  /** 60 while the auto cap is on */
  frameCap: number | undefined
  /** effective render distance limit (undefined: the requested one) */
  viewDistanceLimit: number | undefined

  private readonly opts: Required<AdaptivePacingOptions>
  /** frame end times and gaps, oldest first (only the last `raiseSpanMs` are kept) */
  private times: number[] = []
  private gaps: number[] = []
  private head = 0
  private quietUntil = 0
  private lastEvalAt = 0
  /** render distance before the first lowering: raises stop there */
  private ceilingDistance: number | undefined
  private lastRaiseAt = -Infinity
  private blockedDistance: number | undefined
  private blockedUntil = -Infinity
  private readonly medianScratch: number[] = []
  private capReleasedAt = -Infinity
  private capHoldUntil = -Infinity

  constructor(options: AdaptivePacingOptions = {}) {
    this.opts = { ...DEFAULTS, ...options }
  }

  /** For the debug line: hitches per minute and median frame over the last `lowerSpanMs`, the distance before lowering. */
  status(now: number) {
    const s = this.stats(now, this.opts.lowerSpanMs)
    return {
      settling: now < this.quietUntil,
      hitchesPerMin: s.hitchesPerMin,
      gpuBound: s.medianMs > this.opts.gpuBoundMedianMs,
      lowerFrom: this.ceilingDistance
    }
  }

  /**
   * Frames are paced on purpose now (a frame limit: background rendering of an unfocused window, the player's limit): they say nothing
   * about stutter. Forget the frames so far and judge again from frames after the pacing ends (a 20 FPS background limit made every
   * frame a 50 ms "hitch" and switched the 60 FPS cap on for a 170 Hz screen).
   */
  hold(now: number) {
    this.clearFrames()
    this.quietUntil = Math.max(this.quietUntil, now + this.opts.graceMs)
  }

  /** New world, dimension or teleport: start over, keep nothing from the last place. */
  reset(now: number) {
    this.frameCap = undefined
    this.viewDistanceLimit = undefined
    this.ceilingDistance = undefined
    this.blockedDistance = undefined
    this.blockedUntil = -Infinity
    this.lastRaiseAt = -Infinity
    this.capReleasedAt = -Infinity
    this.capHoldUntil = -Infinity
    this.clearFrames()
    this.quietUntil = now + this.opts.graceMs
  }

  /**
   * One rendered frame. `currentViewDistance`: the render distance the renderer shows now.
   * Returns the change when something changed.
   */
  onFrame(now: number, gapMs: number, currentViewDistance: number): AdaptivePacingChange | undefined {
    // frames during the grace time are the change itself (columns reloading): not counted
    if (now >= this.quietUntil && gapMs > 0 && gapMs < this.opts.ignoreGapsOverMs) {
      this.times.push(now)
      this.gaps.push(gapMs)
    }
    // drop frames older than the longest span (compact now and then)
    const oldest = now - this.opts.raiseSpanMs
    while (this.head < this.times.length && this.times[this.head]! < oldest) this.head++
    if (this.head > 512) {
      this.times = this.times.slice(this.head)
      this.gaps = this.gaps.slice(this.head)
      this.head = 0
    }
    if (now < this.quietUntil || now - this.lastEvalAt < 1000) return undefined
    this.lastEvalAt = now
    return this.evaluate(now, currentViewDistance)
  }

  private evaluate(now: number, current: number): AdaptivePacingChange | undefined {
    const o = this.opts
    const lower = this.stats(now, o.lowerSpanMs)
    const raise = this.stats(now, o.raiseSpanMs)

    if (this.frameCap === undefined && lower.covered && lower.fps > o.capAboveFps && lower.hitchesPerMin >= o.capHitchesPerMin) {
      this.frameCap = 60
      // capped again soon after a release: the release failed, keep the cap for a while
      if (now - this.capReleasedAt < o.failedRaiseMs) this.capHoldUntil = now + o.ceilingHoldMs
      return this.changed(now, `${lower.hitchesPerMin.toFixed(0)} hitches/min at ${lower.fps.toFixed(0)} FPS: cap at 60`)
    }

    // the cap goes again once play stays smooth (it used to stay for the whole session)
    if (this.frameCap !== undefined && raise.covered && raise.hitchesPerMin <= o.raiseHitchesPerMin && now >= this.capHoldUntil) {
      this.frameCap = undefined
      this.capReleasedAt = now
      return this.changed(now, `${raise.hitchesPerMin.toFixed(1)} hitches/min: no cap`)
    }

    if (lower.covered && lower.hitchesPerMin >= o.lowerHitchesPerMin && lower.medianMs <= o.gpuBoundMedianMs && current > o.minViewDistance) {
      const failedRaise = now - this.lastRaiseAt < o.failedRaiseMs
      if (failedRaise) {
        this.blockedDistance = current
        this.blockedUntil = now + o.ceilingHoldMs
      }
      this.ceilingDistance ??= current
      this.viewDistanceLimit = current - 1
      return this.changed(
        now,
        `${lower.hitchesPerMin.toFixed(0)} hitches/min: render distance ${current} -> ${current - 1}${failedRaise ? ' (raise failed)' : ''}`
      )
    }

    if (this.viewDistanceLimit !== undefined && raise.covered && raise.hitchesPerMin <= o.raiseHitchesPerMin) {
      const next = this.viewDistanceLimit + 1
      if (this.blockedDistance !== undefined && next >= this.blockedDistance && now < this.blockedUntil) return undefined
      this.lastRaiseAt = now
      this.viewDistanceLimit = this.ceilingDistance !== undefined && next >= this.ceilingDistance ? undefined : next
      if (this.viewDistanceLimit === undefined) this.ceilingDistance = undefined
      return this.changed(now, `${raise.hitchesPerMin.toFixed(1)} hitches/min: render distance up to ${next}`)
    }
    return undefined
  }

  private changed(now: number, reason: string): AdaptivePacingChange {
    // the next judgement starts from frames after the change settled
    this.clearFrames()
    this.quietUntil = now + this.opts.graceMs
    return { frameCap: this.frameCap, viewDistanceLimit: this.viewDistanceLimit, reason }
  }

  private clearFrames() {
    this.times = []
    this.gaps = []
    this.head = 0
  }

  private stats(now: number, spanMs: number) {
    const from = now - spanMs
    let frames = 0
    let hitches = 0
    let first = Infinity
    const gaps = this.medianScratch
    gaps.length = 0
    for (let i = this.head; i < this.times.length; i++) {
      const t = this.times[i]!
      if (t < from) continue
      frames++
      gaps.push(this.gaps[i]!)
      if (t - this.gaps[i]! < first) first = t - this.gaps[i]!
      if (this.gaps[i]! > this.opts.hitchMs) hitches++
    }
    const seconds = frames > 0 ? (now - first) / 1000 : 0
    gaps.sort((a, b) => a - b)
    return {
      medianMs: gaps.length > 0 ? gaps[gaps.length >> 1]! : 0,
      // the span is (almost) fully observed
      covered: seconds * 1000 >= spanMs * 0.9,
      fps: seconds > 0 ? frames / seconds : 0,
      hitchesPerMin: seconds > 0 ? (hitches * 60) / seconds : 0
    }
  }
}
