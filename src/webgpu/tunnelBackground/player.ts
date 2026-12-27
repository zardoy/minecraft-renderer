/** Jetpack flight: the player goes where they look, the tunnel wall costs speed. */
import type { Tunnel } from './tunnel'

export const SPEED = { brake: 35, cruise: 110, boost: 200 }
const HALF = 0.4
const STEP = 0.3

export class Player {
  x = 0
  y = 0
  z = 0
  yaw = 0
  pitch = 0
  /** Direction of flight, follows the look direction with a little drift. */
  dir: [number, number, number] = [0, 0, 1]
  speed = 60
  distance = 0
  crashes = 0
  /** Fades from 1 to 0 after touching a wall, for the camera shake. */
  shake = 0
  private touching = false

  place(tunnel: Tunnel, z: number): void {
    ;[this.x, this.y] = tunnel.guide(z)
    this.z = z
    this.speed = 60
    this.lookAtGuide(tunnel, 1)
    this.dir = this.look()
    this.shake = this.crashes = this.distance = 0
  }

  look(): [number, number, number] {
    const c = Math.cos(this.pitch)
    return [Math.sin(this.yaw) * c, Math.sin(this.pitch), Math.cos(this.yaw) * c]
  }

  /**
   * Autopilot: turns `share` of the way to the direction the best line has where the turn takes effect (looking and drifting
   * take about 0.2 s), plus what brings the player back onto the line.
   */
  lookAtGuide(tunnel: Tunnel, share: number): void {
    const at = this.z + this.speed * 0.21,
      back = Math.max(12, this.speed * 0.4)
    const [ax, ay] = tunnel.guide(at - 4),
      [bx, by] = tunnel.guide(at + 4),
      [gx, gy] = tunnel.guide(this.z)
    const dx = (bx - ax) / 8 + (gx - this.x) / back,
      dy = (by - ay) / 8 + (gy - this.y) / back
    this.yaw += (Math.atan2(dx, 1) - this.yaw) * share
    this.pitch += (Math.atan2(dy, Math.hypot(dx, 1)) - this.pitch) * share
  }

  update(dt: number, tunnel: Tunnel, target: number): void {
    const look = this.look()
    this.speed += (target - this.speed) * (1 - Math.exp(-dt * (target > this.speed ? 1.1 : 2)))
    const turn = 1 - Math.exp(-dt * 7)
    const d = this.dir
    for (let i = 0; i < 3; i++) d[i] = d[i]! + (look[i]! - d[i]!) * turn
    const length = Math.hypot(...d) || 1
    for (let i = 0; i < 3; i++) d[i] = d[i]! / length

    const way = this.speed * dt,
      steps = Math.max(1, Math.ceil(way / STEP)),
      step = way / steps
    const z0 = this.z
    let hit = false
    for (let s = 0; s < steps; s++) {
      if (!this.move(tunnel, d[0] * step, 0, 0)) {
        d[0] *= -0.25
        hit = true
      }
      if (!this.move(tunnel, 0, d[1] * step, 0)) {
        d[1] *= -0.25
        hit = true
      }
      if (!this.move(tunnel, 0, 0, d[2] * step)) {
        // head on: thrown back
        d[2] *= -0.4
        this.speed = Math.min(this.speed, 30)
        hit = true
      }
      if (hit) break
    }
    if (hit) {
      if (!this.touching) this.crashes++
      this.speed = Math.max(12, this.speed * Math.exp(-dt * 6))
      this.shake = Math.max(this.shake, Math.min(1, 0.25 + this.speed / 250))
    }
    this.touching = hit
    this.shake *= Math.exp(-dt * 5)
    this.distance += this.z - z0
  }

  private move(tunnel: Tunnel, mx: number, my: number, mz: number): boolean {
    const x = this.x + mx,
      y = this.y + my,
      z = this.z + mz
    if (!this.free(tunnel, x, y, z) && this.free(tunnel, this.x, this.y, this.z)) return false
    this.x = x
    this.y = y
    this.z = z
    return true
  }

  private free(tunnel: Tunnel, x: number, y: number, z: number): boolean {
    for (let i = 0; i < 8; i++) {
      if (!tunnel.isAir(Math.floor(x + (i & 1 ? HALF : -HALF)), Math.floor(y + (i & 2 ? HALF : -HALF)), Math.floor(z + (i & 4 ? HALF : -HALF)))) return false
    }
    return true
  }
}
