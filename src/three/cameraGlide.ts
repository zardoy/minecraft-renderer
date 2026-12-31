/**
 * Moves the camera evenly between the player's positions, which arrive 20 times a second.
 *
 * Gliding for exactly one tick from the moment a position arrives is only even while every tick is on time: after a late one the camera
 * stands still for a frame, after an early one it jumps ahead. Measured in flight, the camera's speed was off by 13% on a computer and by
 * 60% on a Mali-G52 phone, at a frame rate that looked fine. So the positions get the times of a steady clock, and the camera stays
 * behind it by a reserve as long as the ticks were late recently (none where they are on time).
 */

import { FrameClock } from './frameClock'
import { getCameraMovementTweenDurationMs, type CameraMovementMode, type Vec3Like } from './entity/interpolationPolicy'

const TICK_MS = 50
/** A tick later than this is the first one after standing still (or after a freeze), not a late one. */
const PAUSE_MS = 100
/** How much of a tick's error the clock takes over: it follows the real rate without following every tick. */
const CLOCK_GAIN = 0.1
const MAX_RESERVE_MS = 50
/** Per tick: half of the reserve is gone after about 3 s. */
const RESERVE_DECAY = 0.99

type Stop = Vec3Like & { at: number }

export class CameraGlide {
  private from: Stop | undefined
  /** Where the camera has to be, and when. */
  private stops: Stop[] = []
  private clock = -Infinity
  private reserve = 0
  private lastUpdate = -Infinity
  private readonly frames = new FrameClock()

  /** The camera was put somewhere: nothing left to glide to. */
  stop(): void {
    this.from = undefined
    this.stops = []
    this.clock = -Infinity
  }

  /** `current`: where the camera is now. */
  moveTo(target: Vec3Like, mode: CameraMovementMode, current: Vec3Like, now: number): void {
    const { x, y, z } = target
    if (mode !== 'local-player') {
      this.stop()
      this.from = { x: current.x, y: current.y, z: current.z, at: now }
      this.stops.push({ x, y, z, at: now + getCameraMovementTweenDurationMs(mode) })
      return
    }

    const late = now - (this.clock + TICK_MS)
    const isPause = late > PAUSE_MS
    const clock = isPause ? now : this.clock + TICK_MS + late * CLOCK_GAIN
    if (clock - now > TICK_MS && this.stops.length > 0) {
      // more positions than ticks (sneaking moves the eyes in between, a freeze is caught up): they must not queue up
      Object.assign(this.stops.at(-1)!, { x, y, z })
      return
    }
    this.clock = clock
    this.reserve = Math.min(Math.max(isPause ? 0 : now - clock, this.reserve * RESERVE_DECAY), MAX_RESERVE_MS)

    if (this.stops.length === 0) {
      // it stands: since the last frame, or it has just got here and no frame has shown that yet
      const since = this.from && !isPause ? Math.max(this.from.at, this.lastUpdate) : now
      this.from = { x: current.x, y: current.y, z: current.z, at: Math.min(since, now) }
    }
    this.stops.push({ x, y, z, at: clock + TICK_MS + this.reserve })
  }

  /** Where the camera is in the frame of `frameTime`, to be called in every frame; undefined = stays where it is. */
  update(frameTime: number): Vec3Like | undefined {
    const now = this.frames.next(frameTime)
    this.lastUpdate = now
    const { stops } = this
    if (stops.length === 0) return undefined
    while (stops.length > 0 && stops[0]!.at <= now) this.from = stops.shift()
    const from = this.from!
    const to = stops[0]
    if (!to) return from
    const t = Math.max((now - from.at) / Math.max(to.at - from.at, 1), 0)
    return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, z: from.z + (to.z - from.z) * t }
  }
}
