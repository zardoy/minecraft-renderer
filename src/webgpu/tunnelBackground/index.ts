/**
 * The tunnel as a background, for example of a menu: an endless flight nobody steers. Works on the page and in a worker, loads no files.
 * Whoever owns the canvas sets the size and asks for the frames.
 */
import { BLOCKS_PNG } from './blocksPng'
import { Player } from './player'
import { emptySlots, Renderer } from './tunnelRenderer'
import { FACE_WORDS, MAX_FACES, SLAB, SlabBuilder } from './slab'
import { Tunnel } from './tunnel'

export type TunnelBackgroundOptions = {
  /** Slower, darker and without the patterns that have obstacles or loud colors. */
  calm?: boolean
  /** Another tunnel per number, random by default. */
  seed?: number
  /** A still picture. */
  reducedMotion?: boolean
}

export type TunnelBackground = {
  /** In CSS pixels. */
  setSize(width: number, height: number, pixelRatio: number): void
  /** Flies on to `now` (ms, as in requestAnimationFrame) and draws. */
  render(now: number): void
  /** Frees the GPU memory and the canvas. */
  dispose(): void
}

export const TUNNEL_LOOKS = {
  full: { patterns: undefined, speed: 110, brightness: 1 },
  /** rainbow rings, neon corners, crystal cave */
  calm: { patterns: [0, 1, 3], speed: 32, brightness: 0.65 }
}
const START = 64
const FIRST_SLABS = 6

/** Resolves when the first `render` draws a real picture. Rejects where there is no WebGPU. */
export async function createTunnelBackground(canvas: HTMLCanvasElement | OffscreenCanvas, options: TunnelBackgroundOptions = {}): Promise<TunnelBackground> {
  const { patterns, speed, brightness } = options.calm ? TUNNEL_LOOKS.calm : TUNNEL_LOOKS.full
  // phones see half as far
  const phone = /Mobi|Android|iPhone|iPad/.test(navigator.userAgent)
  const slots = emptySlots(phone ? 32 : 64),
    view = slots.length - 2
  let lost = false
  const renderer = await Renderer.create(canvas, {
    blocks: BLOCKS_PNG,
    slots: slots.length,
    brightness,
    powerPreference: 'low-power',
    onLost: () => (lost = true)
  })

  const tunnel = new Tunnel({ seed: options.seed ?? Math.floor(Math.random() * 1e9), light: 'auto', patterns })
  const builder = new SlabBuilder(tunnel)
  const faces = new Uint32Array(MAX_FACES * FACE_WORDS)
  const player = new Player()
  player.place(tunnel, START)
  player.speed = speed

  /** Slabs without a gap in front of the player. */
  const ready = (): number => {
    const here = Math.floor(player.z / SLAB)
    let n = 0
    while (n < view && slots[(here + n) % slots.length]!.index === here + n) n++
    return n
  }
  /** Builds the next missing slab, a few ms. False when all are there. */
  const build = (): boolean => {
    const n = ready()
    if (n === view) return false
    const index = Math.floor(player.z / SLAB) + n,
      slot = index % slots.length
    const result = builder.build(index, faces)
    renderer.upload(slot, faces.buffer, result.faces * FACE_WORDS * 4)
    Object.assign(slots[slot]!, { index, faces: result.faces, originX: result.originX, originY: result.originY })
    return true
  }
  /** Finished tunnel in blocks: the fog ends there, so its end is never seen. */
  const readyBlocks = () => (Math.floor(player.z / SLAB) + ready()) * SLAB - player.z - 8

  for (let i = 0; i < FIRST_SLABS; i++) build()
  let last = NaN,
    fogFar = readyBlocks(),
    changed = true
  return {
    setSize(width, height, pixelRatio) {
      // 32 bytes per pixel
      renderer.setSize(width, height, Math.min(pixelRatio, phone ? 1.5 : 2))
      changed = true
    },
    render(now) {
      if (lost) return
      // the first frame, and the first after a pause, do not jump
      const dt = Number.isNaN(last) ? 0 : Math.max(0, Math.min((now - last) / 1000, 0.1))
      last = now
      const built = build()
      if (options.reducedMotion) {
        if (!built && !changed) return
        fogFar = readyBlocks()
      } else {
        player.lookAtGuide(tunnel, 1 - Math.exp(-dt * 14))
        player.update(dt, tunnel, speed)
        fogFar = Math.min(readyBlocks(), fogFar + (readyBlocks() - fogFar) * (1 - Math.exp(-dt * 3)))
      }
      changed = false
      const { x, y, z, yaw, pitch } = player
      renderer.draw(slots, { x, y, z, yaw, pitch, roll: 0, fov: 1.45, fog: tunnel.fog(z + 120), fogFar })
    },
    dispose() {
      lost = true
      renderer.dispose()
    }
  }
}
