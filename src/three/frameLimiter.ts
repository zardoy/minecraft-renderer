/**
 * Frame rate limit for a requestAnimationFrame loop.
 *
 * The first version compared `performance.now()` with exactly 1000 / limit and skipped every frame that came even slightly early. On a
 * 60 Hz screen with the limit at 60, vsync jitter (16.5 ms, 16.6 ms...) made it skip every other frame: 33 ms frames, ~40 FPS instead of
 * 60 on a Mali-G57 phone. Here frames are taken on an ideal schedule (start + n / limit) with a slack of a few ms, so a screen at the
 * limit renders every vsync, and a faster screen (90 / 120 Hz) renders the vsyncs closest to the schedule.
 */
export class FrameLimiter {
  /** time the next frame is due (ms, rAF timestamp clock) */
  private nextDue = -Infinity

  constructor(
    /** how early a frame may come and still be taken (vsync jitter) */
    private readonly slackMs = 3
  ) {}

  /** `now`: the rAF timestamp of this frame. Returns false to skip it. */
  shouldRender(now: number, fpsLimit: number | undefined): boolean {
    if (!fpsLimit || fpsLimit <= 0) {
      this.nextDue = -Infinity
      return true
    }
    const interval = 1000 / fpsLimit
    if (now < this.nextDue - this.slackMs) return false
    // keep the ideal schedule; after a stall (or the first frame) start again from now instead of rendering a burst to catch up
    this.nextDue = now - this.nextDue > interval ? now + interval : this.nextDue + interval
    return true
  }

  reset() {
    this.nextDue = -Infinity
  }
}
