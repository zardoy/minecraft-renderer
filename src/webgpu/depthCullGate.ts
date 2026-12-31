/**
 * Decides whether leaving out what is behind nearer blocks (`DepthCull`) pays off right now. It has a fixed price per pixel (the depth
 * pyramid) and saves something per hidden face, so on a mountain top, or with a short render distance, it would only cost. The picture is
 * the same either way.
 */

/**
 * Hidden faces per pixel from which it is worth it. Apple M GPU, 2000x1200, render distance 12: the price is about 0.2 ms; views with
 * 75k-190k hidden faces came out even or slightly worse, those with 260k-350k gained 0.3-0.6 ms of 1.5-1.8.
 */
const WORTH_FACES_PER_PIXEL = 0.06
/** After it turned out to hide too little. */
const RETRY_MS = 5000
/** Counts come a few frames late: the first ones after a switch are still from before it. */
const STALE_READINGS = 2

export type DepthCullMode = 'auto' | 'on' | 'off'

export class DepthCullGate {
  /** In the last reading. */
  hidden = 0
  private worthIt = false
  private retryAt = Number.NEGATIVE_INFINITY
  private stale = 0

  isActive(mode: DepthCullMode): boolean {
    return mode === 'on' || (mode === 'auto' && this.worthIt)
  }

  /** The faces drawn and left out in a recent frame. */
  update(drawn: number, hidden: number, pixels: number, now: number): void {
    this.hidden = hidden
    if (this.stale > 0) {
      this.stale--
      return
    }
    const worth = pixels * WORTH_FACES_PER_PIXEL
    if (this.worthIt ? hidden >= worth : drawn < worth || now < this.retryAt) return
    if (this.worthIt) this.retryAt = now + RETRY_MS
    this.worthIt = !this.worthIt
    this.stale = STALE_READINGS
  }
}
