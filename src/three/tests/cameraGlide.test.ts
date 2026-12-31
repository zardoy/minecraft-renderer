import { describe, expect, it } from 'vitest'

import { CameraGlide } from '../cameraGlide'

const SPEED = 0.01

/** Walks along x with ticks at `tickTimes`, 60 frames a second: the camera's speed per frame against the player's, from `after` on. */
function speeds(tickTimes: number[], after = 1000): number[] {
  const glide = new CameraGlide()
  const camera = { x: 0, y: 0, z: 0 }
  const out: number[] = []
  let tick = 0
  let last = 0
  for (let now = 0; now < tickTimes.at(-1)!; now += 1000 / 60) {
    while (tickTimes[tick]! <= now) {
      glide.moveTo({ x: (tick + 1) * 50 * SPEED, y: 0, z: 0 }, 'local-player', camera, tickTimes[tick]!)
      tick++
    }
    Object.assign(camera, glide.update(now))
    if (now > after) out.push((camera.x - last) / (1000 / 60) / SPEED)
    last = camera.x
  }
  return out
}
const ticks = (count: number, offset: (i: number) => number) => Array.from({ length: count }, (_, i) => i * 50 + offset(i))

describe('CameraGlide', () => {
  it('moves at the speed of the player when ticks are on time', () => {
    for (const speed of speeds(ticks(100, () => 0))) expect(speed).toBeCloseTo(1, 5)
  })

  it('neither stops nor jumps when ticks come early and late', () => {
    // up to 20 ms late, as on a busy phone
    const all = speeds(
      ticks(200, i => [0, 14, 3, 20, 7, 1, 18][i % 7]!),
      2000
    )
    expect(Math.min(...all)).toBeGreaterThan(0.8)
    expect(Math.max(...all)).toBeLessThan(1.2)
  })

  it('stays even when two ticks arrive together every 100 ms', () => {
    const all = speeds(
      ticks(200, i => (i % 2 ? 0 : 50)),
      2000
    )
    expect(Math.min(...all)).toBeGreaterThan(0.7)
    expect(Math.max(...all)).toBeLessThan(1.3)
  })

  it('arrives after one tick and stays there', () => {
    const glide = new CameraGlide()
    const zero = { x: 0, y: 0, z: 0 }
    glide.moveTo({ x: 1, y: 2, z: 3 }, 'local-player', zero, 1000)
    expect(glide.update(1025)).toEqual({ x: 0.5, y: 1, z: 1.5 })
    expect(glide.update(1060)).toMatchObject({ x: 1, y: 2, z: 3 })
    expect(glide.update(1070)).toBeUndefined()
  })

  it('does not fall behind when the position changes every frame', () => {
    const glide = new CameraGlide()
    const camera = { x: 0, y: 0, z: 0 }
    for (let i = 1; i <= 60; i++) {
      glide.moveTo({ x: 0, y: i, z: 0 }, 'local-player', camera, i * 16)
      Object.assign(camera, glide.update(i * 16))
    }
    Object.assign(camera, glide.update(60 * 16 + 160))
    expect(camera.y).toBe(60)
  })

  it('spectating glides from where the camera is, and stop() forgets the target', () => {
    const glide = new CameraGlide()
    glide.moveTo({ x: 3, y: 0, z: 0 }, 'spectating', { x: 0, y: 0, z: 0 }, 0)
    expect(glide.update(75)!.x).toBeCloseTo(1.5)
    glide.moveTo({ x: 0, y: 0, z: 0 }, 'spectating', { x: 1.5, y: 0, z: 0 }, 75)
    expect(glide.update(150)!.x).toBeCloseTo(0.75)
    glide.stop()
    expect(glide.update(160)).toBeUndefined()
  })
})
