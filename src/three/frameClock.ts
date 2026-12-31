/**
 * When a frame is shown. Screens refresh at even times, but the time a browser gives an animation frame is not always even: in Safari it
 * is off by up to 3 ms from frame to frame (14 to 21 ms at 60 Hz), and a camera moved by it goes 20% too far in one frame and not far
 * enough in the next. In Chrome the times are even already, then this changes nothing.
 */

/** Frames the length of a refresh is measured over. */
const FRAMES = 40
/** In groups of so many: the errors of the frames in between cancel each other. */
const GROUP = 8
/** After this long (ms) without a frame everything starts again. */
const PAUSE_MS = 100
/** How much of a frame's error the clock takes over: it follows the real times without following every frame. */
const GAIN = 0.05
/** A frame is often late by itself and the next one on time again, so it counts as two refreshes only from 1.6 on. */
const LATE = 0.4

const middle = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1]!

export class FrameClock {
  /** What the browser said, the newest one last. */
  private readonly times: number[] = []
  private shown = -Infinity
  private refresh = 0

  /** `time`: what the browser says, once per frame. */
  next(time: number): number {
    const { times } = this
    const step = time - (times.at(-1) ?? -Infinity)
    if (step <= 0) return this.shown
    if (step > PAUSE_MS) times.length = 0
    times.push(time)
    if (times.length > FRAMES) times.shift()
    if (times.length <= GROUP) return (this.shown = Math.max(time, this.shown))

    const measured = this.measureRefresh()
    // the length of a refresh does not change, only what is measured does
    const isOther = Math.abs(measured - this.refresh) > measured * 0.1
    this.refresh = isOther ? measured : this.refresh + (measured - this.refresh) * GAIN
    const { refresh } = this
    // from the steady time, not from the last frame's: that one can be off as well
    const expected = this.shown + Math.max(Math.floor((time - this.shown) / refresh + LATE), 1) * refresh
    const error = time - expected
    // that far off it is not the browser's error: another screen, or a refresh rate that changes
    const isOff = Math.abs(error) > refresh * (1 - LATE) + 1
    return (this.shown = isOff ? Math.max(time, this.shown) : expected + error * GAIN)
  }

  private measureRefresh(): number {
    const { times } = this
    const steps = times.slice(1).map((time, i) => time - times[i]!)
    const usual = middle(steps)
    const short = steps[Math.floor(steps.length / 5)]!
    // when most frames take two refreshes, the short ones show how long one is
    const typical = short < usual * 0.65 ? short : usual
    const singles = steps.filter(step => Math.abs(step - typical) < typical * 0.3)
    const about = singles.reduce((sum, step) => sum + step, 0) / singles.length
    return middle(
      times.slice(GROUP).map((time, i) => {
        const group = time - times[i]!
        return group / Math.max(Math.round(group / about), 1)
      })
    )
  }
}
