/** Time for most of a FOV change (sprint, zoom, bow, the setting). */
const FOV_TRANSITION_MS = 200
/** Degrees: closer than this counts as arrived. */
const FOV_EPSILON = 0.01

/** Eases the camera's FOV towards its target, one step per rendered frame. */
export class SmoothFov {
  private current: number | undefined
  private lastTime = 0

  /** Jump to a value; the next `update` eases from there. */
  set(fov: number): void {
    this.current = fov
  }

  /** `baseFov` is the setting, `multiplier` the gameplay scale (sprint, bow, zoom). Returns the FOV to draw this frame with. */
  update(baseFov: number, multiplier: number, now = performance.now()): number {
    const target = baseFov * (Number.isFinite(multiplier) ? multiplier : 1)
    const progress = Math.min((now - this.lastTime) / FOV_TRANSITION_MS, 1)
    this.lastTime = now
    this.current ??= target
    this.current += (target - this.current) * (1 - (1 - progress) ** 3)
    if (Math.abs(this.current - target) < FOV_EPSILON) this.current = target
    return this.current
  }
}
