/**
 * New chunks fade in, the WebGPU side of `three/sectionFade.ts` (same rules and timing as the WebGL renderer).
 *
 * The cull passes and the block shaders read the same start times: sections that are still fading are left out of the opaque draws and
 * drawn after them with blending (`WorldPass`, `fading`), water and glass fade with their own alpha. While nothing fades there is no
 * extra draw.
 */

import * as THREE from 'three/webgpu'
import { Fn, If, clamp, float, int, length, max, mix, uniform } from 'three/tsl'

import type { WorldRendererConfig } from '../graphicsBackend'
import { chunkRevealSeconds } from '../three/chunkReveal'
import { SectionFadeTimes } from '../three/sectionFade'
import { SECTION_FADE_RING, SECTION_FADE_Y } from '../three/shaders/sectionFadeGlsl'
import { DirtyRanges } from './dirtyRanges'
import { revealHasLines } from './shaders/sectionFadeNode'
import { node, storageTyped } from './shaders/tslCompat'

export class SectionFadeGPU extends SectionFadeTimes {
  readonly times = new THREE.StorageBufferAttribute(this.data, 1)
  /** x: now, y: duration, both seconds. */
  readonly clock = uniform(new THREE.Vector2(0, 0))
  /** 1: the look shows the far sides of blocks too, the cull has to keep them. */
  readonly bothSides = uniform(0)
  private readonly minY = uniform(0)
  /** One column's sections are up to a few thousand entries apart: one write per column. */
  private readonly dirty = new DirtyRanges(256)
  private fadingUntil = 0

  /** Once per frame. Returns whether any section can still be fading. */
  sync(config: Pick<WorldRendererConfig, 'chunkReveal' | 'chunkFadeMs'>, worldMinY: number, nowMs: number, around?: SectionFadeTimes['firstWave']): boolean {
    this.durationSec = chunkRevealSeconds(config.chunkReveal, config.chunkFadeMs)
    this.lateSectionsFadeAlone = config.chunkReveal === 'fade'
    this.firstWave = config.chunkReveal === 'fade' ? undefined : around
    this.bothSides.value = revealHasLines(config.chunkReveal) ? 1 : 0
    this.setMinSectionY(worldMinY)
    this.minY.value = Math.floor(worldMinY / 16)
    this.clock.value.set(this.now(nowMs), this.durationSec)
    this.dirty.flush([[this.times, 1]])
    return this.clock.value.x < this.fadingUntil
  }

  /** Without a duration (setting at 0) it is there at once. */
  sectionShown(sectionKey: string, nowMs?: number): void {
    if (this.durationSec > 0) super.sectionShown(sectionKey, nowMs)
    else this.sectionShownWithoutFade(sectionKey)
  }

  protected timeChanged(index: number): void {
    this.dirty.add(index, index + 1)
    this.fadingUntil = Math.max(this.fadingUntil, this.data[index]! + this.durationSec)
  }

  protected allTimesChanged(): void {
    this.dirty.clear()
    this.dirty.add(0, this.data.length)
    this.fadingUntil = 0
  }

  /**
   * How much of a section is there, 0..1. `section`: three int nodes, `columnCenter`: its column's middle relative to the camera (the
   * whole column is always at one stage, and the camera's own column does not fade).
   */
  visibility(section: { x: any; y: any; z: any }, columnCenter: any): any {
    const times = storageTyped(this.times, 'float', this.data.length).toReadOnly()
    return Fn(() => {
      const result = float(1).toVar()
      const y = node(int(section.y).sub(int(this.minY))).toVar()
      If(y.greaterThanEqual(int(0)).and(y.lessThan(int(SECTION_FADE_Y))), () => {
        const wrap = int(SECTION_FADE_RING - 1)
        const row = node(int(section.z)).bitAnd(wrap).mul(int(SECTION_FADE_Y)).add(y)
        const start = node(times.element(row.mul(int(SECTION_FADE_RING)).add(node(int(section.x)).bitAnd(wrap)))).toVar()
        If(start.greaterThan(float(0)), () => {
          const progress = clamp(node(this.clock.x).sub(start).div(max(this.clock.y, 0.001)), 0, 1)
          result.assign(mix(float(1), progress, clamp(node(length(columnCenter)).sub(8).div(8), 0, 1)))
        })
      })
      return result
    })()
  }

  dispose(renderer: THREE.WebGPURenderer): void {
    ;(renderer as any)._attributes?.delete(this.times)
  }
}
