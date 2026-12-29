import { describe, expect, it } from 'vitest'

import { SECTION_FADE_RING, SECTION_FADE_Y } from '../../three/shaders/sectionFadeGlsl'
import { createVisibleList, DRAW_CHUNK_QUADS } from '../cullCompute'
import { createFakeGpu } from './fakeGpu'
import { FIRST_WAVE_SECONDS } from '../../three/sectionFade'
import { chunkRevealSeconds, type ChunkReveal } from '../../three/chunkReveal'
import { SectionFadeGPU } from '../sectionFadeGPU'

const plain = { chunkReveal: 'fade' as const, chunkFadeMs: 750 }

describe('SectionFadeGPU', () => {
  it('writes a start time where the shader looks for it', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    fade.sync(plain, -64, now)
    fade.sectionShown('-16,32,1040', now)
    // section -1, 2, 65 in a world that starts at section -4
    const row = (65 & (SECTION_FADE_RING - 1)) * SECTION_FADE_Y + (2 + 4)
    const index = row * SECTION_FADE_RING + (-1 & (SECTION_FADE_RING - 1))
    expect((fade.times.array as Float32Array)[index]).toBeCloseTo(fade.now(now), 3)
  })

  it('is fading only until the last new section is there', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    expect(fade.sync(plain, 0, now)).toBe(false)
    fade.sectionShown('0,0,0', now)
    expect(fade.sync(plain, 0, now + 16)).toBe(true)
    fade.sectionShown('16,0,0', now + 500)
    expect(fade.sync(plain, 0, now + 1000)).toBe(true)
    expect(fade.sync(plain, 0, now + 1300)).toBe(false)
  })

  it('uploads only what changed', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    fade.sync(plain, 0, now)
    expect(fade.times.updateRanges).toHaveLength(0)
    fade.sectionShown('0,0,0', now)
    fade.sync(plain, 0, now)
    expect(fade.times.updateRanges).toEqual([{ start: 0, count: 1 }])
  })

  it('does not fade with the setting at 0', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    fade.sync({ chunkReveal: 'fade', chunkFadeMs: 0 }, 0, now)
    fade.sectionShown('0,0,0', now)
    expect(fade.startOf('0,0,0')).toBe(0)
    expect(fade.sync({ chunkReveal: 'fade', chunkFadeMs: 0 }, 0, now)).toBe(false)
  })

  it('forgets everything on a world switch', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    fade.sync(plain, 0, now)
    fade.sectionShown('0,0,0', now)
    fade.reset()
    expect(fade.startOf('0,0,0')).toBe(0)
    expect(fade.sync(plain, 0, now)).toBe(false)
  })

  it('lets the first columns of a world appear from the camera outwards, later ones at once', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    const matrix = { chunkReveal: 'matrix' as const, chunkFadeMs: 750 }
    fade.sync(matrix, 0, now, { x: 8, z: 8, radius: 160 })
    fade.sectionShown('0,0,0', now)
    fade.sectionShown('80,0,0', now)
    fade.sectionShown('160,0,0', now)
    const wait = (key: string) => fade.startOf(key) - fade.now(now)
    expect(wait('0,0,0')).toBeCloseTo(0, 3)
    expect(wait('80,0,0')).toBeCloseTo(FIRST_WAVE_SECONDS / 2, 3)
    expect(wait('160,0,0')).toBeCloseTo(FIRST_WAVE_SECONDS, 3)
    fade.sectionShown('160,0,16', now + 5000)
    expect(fade.startOf('160,0,16')).toBeCloseTo(fade.now(now + 5000), 3)
    // still busy with the last one after the first one is done
    expect(fade.sync(matrix, 0, now + 6000)).toBe(true)
    expect(fade.sync(matrix, 0, now + 7000)).toBe(false)
  })

  it('has no opening wave with the plain fade', () => {
    const fade = new SectionFadeGPU()
    const now = performance.now()
    fade.sync(plain, 0, now, { x: 8, z: 8, radius: 160 })
    fade.sectionShown('160,0,0', now)
    expect(fade.startOf('160,0,0')).toBeCloseTo(fade.now(now), 3)
  })

  it('has room for both draws in one visible list, whatever the split', () => {
    const capacity = 100_000
    const { count } = createVisibleList(createFakeGpu().host, capacity, 2)
    const chunks = (items: number) => Math.ceil(items / DRAW_CHUNK_QUADS) * DRAW_CHUNK_QUADS
    for (const fading of [0, 1, DRAW_CHUNK_QUADS, 50_000, capacity - 1, capacity]) {
      expect(chunks(fading) + chunks(capacity - fading)).toBeLessThanOrEqual(count)
    }
  })

  it('a saved look that this version does not know takes the time of the plain fade', () => {
    expect(chunkRevealSeconds('gone' as ChunkReveal, 750)).toBe(0.75)
    expect(chunkRevealSeconds('fade', 0)).toBe(0)
    expect(chunkRevealSeconds('matrix', 0)).toBeGreaterThan(1)
  })
})
