import * as THREE from 'three'
import { SECTION_FADE_RING, SECTION_FADE_Y } from './shaders/sectionFadeGlsl'

/** Until the last of the first columns starts to appear. */
export const FIRST_WAVE_SECONDS = 1.5

/** texels along x: 4 sections per RGBA texel */
const TEX_WIDTH = SECTION_FADE_RING / 4
const TEX_HEIGHT = SECTION_FADE_RING * SECTION_FADE_Y

/**
 * When each section was first shown, for the fade-in (see shaders/sectionFadeGlsl.ts). One float per section in a ring
 * addressed by world section coordinates; 0 = never faded (shown fully). A section fades once per load: remeshes
 * keep it shown, unloading it forgets it (a reloaded section fades again, like vanilla's per-RenderSection uploadedTime).
 * How the times get to the GPU is up to the renderer's subclass.
 */
export abstract class SectionFadeTimes {
  protected readonly data = new Float32Array(TEX_WIDTH * TEX_HEIGHT * 4)
  /** sections whose start time is written for this load */
  private readonly shown = new Set<string>()
  /**
   * Start time per column ("x,z" in blocks): a column is revealed at once, so every section takes its column's start. A section that
   * gets its first mesh after the column was revealed joins in sync. If the column is already done it fades on its own
   * (`lateSectionsFadeAlone`, the plain dissolve), or shows fully: with the futuristic look a late section would show only edges
   * under a finished one (blocks standing on air).
   */
  private readonly columnStart = new Map<string, number>()
  private readonly epoch = performance.now()
  private minSectionY = 0
  /** fade duration (seconds), to tell a finished column */
  durationSec = 0.75
  /** a section that arrives after its column finished fading fades on its own instead of popping in */
  lateSectionsFadeAlone = true
  /**
   * The first columns of a world appear one after the other, from here outwards; undefined: each one as soon as it is there.
   * Only the start is spread out, a column is never shown later than `FIRST_WAVE_SECONDS` after the first one because of it.
   */
  firstWave: { x: number; z: number; radius: number } | undefined
  private firstShown: number | undefined

  /** One entry of `data` changed. */
  protected abstract timeChanged(index: number): void
  protected abstract allTimesChanged(): void

  /** seconds since the epoch, +1 so a start time is never 0 (0 = not fading) */
  now(nowMs = performance.now()): number {
    return (nowMs - this.epoch) / 1000 + 1
  }

  setMinSectionY(minY: number): void {
    this.minSectionY = Math.floor(minY / 16)
  }

  /** The section with world origin key "x,y,z" (blocks) became visible: it fades in with its column, once per load. */
  sectionShown(sectionKey: string, nowMs = performance.now()): void {
    if (this.shown.has(sectionKey)) return
    this.shown.add(sectionKey)
    const [x, , z] = sectionKey.split(',')
    const column = `${x},${z}`
    const now = this.now(nowMs)
    let start = this.columnStart.get(column)
    if (start === undefined || (this.lateSectionsFadeAlone && now - start >= this.durationSec)) {
      // later sections of this column join this new start
      start = now + this.waitForFirstWave(Number(x), Number(z), now)
      this.columnStart.set(column, start)
    }
    const index = this.componentIndex(sectionKey)
    if (index === undefined) return
    this.data[index] = start
    this.timeChanged(index)
  }

  private waitForFirstWave(x: number, z: number, now: number): number {
    this.firstShown ??= now
    if (!this.firstWave) return 0
    const away = Math.min(1, Math.hypot(x + 8 - this.firstWave.x, z + 8 - this.firstWave.z) / Math.max(16, this.firstWave.radius))
    return Math.max(0, this.firstShown + away * FIRST_WAVE_SECONDS - now)
  }

  /** The section is visible without a fade (a block change gave it its first mesh). One that is shown already goes on as it is, fading or not. */
  sectionShownWithoutFade(sectionKey: string): void {
    if (this.shown.has(sectionKey)) return
    this.shown.add(sectionKey)
    const index = this.componentIndex(sectionKey)
    if (index === undefined || this.data[index] === 0) return
    this.data[index] = 0
    this.timeChanged(index)
  }

  /** Start time of the section (seconds, `now()` scale), 0 when it is not fading / outside the stored range. */
  startOf(sectionKey: string): number {
    const index = this.componentIndex(sectionKey)
    return index === undefined ? 0 : this.data[index]!
  }

  /** The section was removed (unloaded, or now empty): when it is shown again it takes its column's start again. */
  sectionForgotten(sectionKey: string): void {
    this.shown.delete(sectionKey)
  }

  /** The column was unloaded: when it comes back it fades in again. */
  columnForgotten(chunkX: number, chunkZ: number): void {
    this.columnStart.delete(`${chunkX},${chunkZ}`)
  }

  /** world switch: nothing is faded any more */
  reset(): void {
    this.shown.clear()
    this.columnStart.clear()
    this.firstShown = undefined
    this.data.fill(0)
    this.allTimesChanged()
  }

  /** component of the section's start time in `data`, undefined when outside the stored y range */
  componentIndex(sectionKey: string): number | undefined {
    const [x, y, z] = sectionKey.split(',').map(Number) as [number, number, number]
    const sy = Math.floor(y / 16) - this.minSectionY
    if (!(sy >= 0 && sy < SECTION_FADE_Y)) return undefined
    const sx = Math.floor(x / 16) & (SECTION_FADE_RING - 1)
    const sz = Math.floor(z / 16) & (SECTION_FADE_RING - 1)
    const texel = (sz * SECTION_FADE_Y + sy) * TEX_WIDTH + (sx >> 2)
    return texel * 4 + (sx & 3)
  }
}

/** The times in a texture: 4 sections per texel. Showing a section uploads one texel. */
export class SectionFade extends SectionFadeTimes {
  readonly texture = new THREE.DataTexture(this.data, TEX_WIDTH, TEX_HEIGHT, THREE.RGBAFormat, THREE.FloatType)

  constructor() {
    super()
    this.texture.magFilter = THREE.NearestFilter
    this.texture.minFilter = THREE.NearestFilter
    this.texture.generateMipmaps = false
    this.texture.needsUpdate = true
  }

  protected timeChanged(index: number): void {
    this.texture.addUpdateRange(index, 1)
    this.texture.needsUpdate = true
  }

  protected allTimesChanged(): void {
    // whole texture: pending single-texel ranges would limit the upload to them
    this.texture.clearUpdateRanges()
    this.texture.needsUpdate = true
  }

  dispose(): void {
    this.texture.dispose()
  }
}
