import { describe, expect, it } from 'vitest'

import { TUNNEL_LOOKS } from '../tunnelBackground'
import { Player } from '../tunnelBackground/player'
import { FACE_WORDS, MAX_FACES, SLAB, SlabBuilder } from '../tunnelBackground/slab'
import { PATTERNS, Tunnel, ZONE } from '../tunnelBackground/tunnel'

const tunnel = (seed: number, patterns?: number[]) => new Tunnel({ seed, light: 'auto', patterns })
const build = (builder: SlabBuilder, index: number) => {
  const out = new Uint32Array(MAX_FACES * FACE_WORDS)
  const result = builder.build(index, out)
  return { ...result, words: out.subarray(0, result.faces * FACE_WORDS) }
}

describe('tunnel background', () => {
  it.each(Object.entries(TUNNEL_LOOKS))('%s: the autopilot flies through every pattern without touching a wall', (_, { patterns, speed }) => {
    const t = tunnel(7, patterns)
    const player = new Player()
    player.place(t, 64)
    const end = 64 + ZONE * (patterns?.length ?? PATTERNS.length)
    for (let i = 0; player.z < end && i < 10_000; i++) {
      player.lookAtGuide(t, 1 - Math.exp(-14 / 30))
      player.update(1 / 30, t, speed)
    }
    expect(player.z).toBeGreaterThanOrEqual(end)
    expect(player.crashes).toBe(0)
  })

  it('every part of the tunnel has walls and fits its place on the GPU', () => {
    const builder = new SlabBuilder(tunnel(3))
    for (let index = 0; index < (ZONE / SLAB) * PATTERNS.length; index += 9) {
      const { faces, dropped } = build(builder, index)
      expect(faces).toBeGreaterThan(500)
      expect(dropped).toBe(0)
    }
  })

  it('a part looks the same whatever was built before it', () => {
    const walked = new SlabBuilder(tunnel(5))
    for (let index = 38; index < 45; index++) build(walked, index)
    expect(build(walked, 45).words).toEqual(build(new SlabBuilder(tunnel(5)), 45).words)
  })

  it('calm keeps to its patterns, however far it flies', () => {
    const t = tunnel(11, TUNNEL_LOOKS.calm.patterns)
    const names = new Set(Array.from({ length: 30 }, (_, i) => t.zone(i).pattern.name))
    expect([...names].sort()).toEqual(['crystal cave', 'neon corners', 'rainbow rings'])
  })
})
