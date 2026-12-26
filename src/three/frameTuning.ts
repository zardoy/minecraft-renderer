/**
 * What the player's frame options and the automatic ones (Auto resolution, Auto smoothness) do to a render loop. Shared by the WebGL and
 * the WebGPU renderer: the loop asks whether to draw this frame and at which pixel ratio, and reports when a frame starts and ends.
 *
 * Only the frame rate, the pixel ratio and the render distance are ever changed automatically. Effects are not: they are compiled into
 * the shaders, and Safari compiles on the main thread (about 190 ms per shader on an iPhone 14 Pro).
 */

import type { GraphicsBackendConfig, NonReactiveState, RendererReactiveState } from '../graphicsBackend/types'
import { AdaptivePacing, type AdaptivePacingChange } from './adaptivePacing'
import { AdaptiveResolution, WEAK_GPU_START_SCALE } from './adaptiveResolution'
import { FrameLimiter } from './frameLimiter'

/** A limit below this paces the frames on purpose, so they say nothing about the GPU; a 60 FPS cap does not. */
const PACED_ON_PURPOSE_FPS = 55

/** Under 55 FPS. */
const SLOW_FRAME_MS = 18.5

const isPageHidden = () => typeof document !== 'undefined' && document.hidden

export class FrameTuning {
  /** Auto frame cap and render distance (`config.adaptivePacing`), judged once `viewDistance` is set. */
  readonly pacing = new AdaptivePacing()
  private readonly resolution = new AdaptiveResolution()
  private readonly limiter = new FrameLimiter()
  /** Render distance the world shows now. */
  viewDistance: (() => number) | undefined
  onPacingChange: ((change: AdaptivePacingChange) => void) | undefined
  /** GPU time per frame where the renderer can measure it, see `AdaptiveResolution.onFrame`. Only asked while frames are slow. */
  gpuMs: (() => number | null | undefined) | undefined

  /** Weak mobile GPU: Auto resolution starts below full, applied once the device pixel ratio is known. */
  private startScale: number | undefined
  private frameStart = 0
  private frameInterval = 0
  private lastGpuMs: number | null | undefined = null

  constructor(
    /** The live config: options are followed as they change. */
    private readonly config: () => GraphicsBackendConfig
  ) {}

  startBelowFullResolution(): void {
    this.startScale = WEAK_GPU_START_SCALE
  }

  /** Current pixel ratio / the full one: below 1 while Auto resolution has lowered it. */
  get resolutionScale(): number {
    return this.resolution.scale
  }

  /** Pixel ratio at full resolution: the device's, up to the resolution option's maximum. */
  basePixelRatio(devicePixelRatio: number): number {
    const cap = this.config().maxPixelRatio
    return cap && cap > 0 ? Math.min(devicePixelRatio, cap) : devicePixelRatio
  }

  /** Pixel ratio to draw with now. */
  pixelRatio(base: number): number {
    const { adaptiveResolution } = this.config()
    if (this.startScale !== undefined) {
      if (adaptiveResolution) this.resolution.setStartScale(this.startScale, base)
      this.startScale = undefined
    }
    if (!adaptiveResolution && this.resolution.scale !== 1) this.resolution.reset()
    return Math.round(base * this.resolution.scale * 100) / 100
  }

  /** The player's frame limit, else the automatic cap. */
  get fpsLimit(): number | undefined {
    const { fpsLimit, adaptivePacing } = this.config()
    return fpsLimit || (adaptivePacing ? this.pacing.frameCap : undefined)
  }

  /** Whether to draw this animation frame. `now`: its timestamp. */
  shouldRender(now: number): boolean {
    return !!this.config().timeoutRendering || this.limiter.shouldRender(now, this.fpsLimit)
  }

  /** Nothing is drawn now (paused): the gap until the next frame is not a slow frame. */
  skipFrame(): void {
    this.frameStart = 0
  }

  beginFrame(now: number): void {
    this.frameInterval = this.frameStart ? now - this.frameStart : 0
    this.frameStart = now
  }

  /** After the frame's JS work. True when `pixelRatio` changed. */
  endFrame(now: number, base: number): boolean {
    const { adaptiveResolution, adaptivePacing, fpsLimit, timeoutRendering } = this.config()
    const { frameStart, frameInterval } = this
    const hidden = isPageHidden()

    if (!adaptivePacing && (this.pacing.frameCap !== undefined || this.pacing.viewDistanceLimit !== undefined)) {
      // switched off while it had lowered something: the player gets it back at once
      this.pacing.reset(now)
      this.onPacingChange?.({ frameCap: undefined, viewDistanceLimit: undefined, reason: 'switched off' })
    }
    if (adaptivePacing && (fpsLimit || timeoutRendering || hidden)) {
      // paced on purpose (background rendering of an unfocused window, the player's limit) or hidden: nothing to judge
      this.pacing.hold(frameStart)
    } else if (adaptivePacing && this.viewDistance && frameInterval > 0) {
      const change = this.pacing.onFrame(frameStart, frameInterval, this.viewDistance())
      if (change) this.onPacingChange?.(change)
    }

    const limit = this.fpsLimit
    const pacedOnPurpose = !!timeoutRendering || (limit !== undefined && limit < PACED_ON_PURPOSE_FPS)
    if (!adaptiveResolution || frameInterval <= 0 || pacedOnPurpose || hidden) return false
    // the renderer measures only while it is asked to: on slow frames, the ones in between take the last answer
    if (this.gpuMs && frameInterval > SLOW_FRAME_MS) this.lastGpuMs = this.gpuMs()
    return this.resolution.onFrame(frameStart, frameInterval, now - frameStart, base, this.gpuMs ? this.lastGpuMs : undefined)
  }

  /**
   * One compact line for the debug screen (readable on a phone): what Auto smoothness and Auto resolution do now, `↓` = lowered by them.
   * e.g. `smooth: RD 2↓ of 3 · cap 60↓ · res 1.2x↓ 60% · 4 hitch/min`; `GPU` when the median frame is slow (resolution's job).
   */
  statusText(pixelRatio: number): string {
    const config = this.config()
    const status = this.pacing.status(performance.now())
    const parts: string[] = []
    if (!config.adaptivePacing) parts.push('off')
    const viewDistance = this.viewDistance?.()
    if (viewDistance !== undefined) {
      parts.push(this.pacing.viewDistanceLimit === undefined ? `RD ${viewDistance}` : `RD ${viewDistance}↓ of ${status.lowerFrom ?? '?'}`)
    }
    if (config.fpsLimit) parts.push(`cap ${config.fpsLimit}`)
    else parts.push(this.pacing.frameCap ? `cap ${this.pacing.frameCap}↓` : 'no cap')
    const ratio = Math.round(pixelRatio * 100) / 100
    const { scale } = this.resolution
    parts.push(scale < 1 ? `res ${ratio}x↓ ${Math.round(scale * 100)}%` : `res ${ratio}x${config.adaptiveResolution ? '' : ' fixed'}`)
    parts.push(status.settling ? 'settling' : `${Math.round(status.hitchesPerMin)} hitch/min${status.gpuBound ? ' GPU' : ''}`)
    // JS heap (Chromium only; on the main thread)
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize
    if (heap) parts.push(`JS ${Math.round(heap / 1024 / 1024)} MB`)
    return `smooth: ${parts.join(' · ')}`
  }
}

/**
 * Judges the pacing on this world from now on. Its render distance limit goes to the WorldView (main thread) through `rendererState`, the
 * status line to the page's debug pane through `nonReactiveState`. Returns the cleanup.
 */
export function startWorldTuning(
  tuning: FrameTuning,
  world: { readonly viewDistance: number; onWorldSwitched: Array<() => void> },
  state: { rendererState: RendererReactiveState; nonReactiveState: NonReactiveState },
  statusText: () => string,
  isStatusVisible: () => boolean
): () => void {
  const reset = () => {
    tuning.pacing.reset(performance.now())
    state.rendererState.world.viewDistanceLimit = 0
  }
  reset()
  tuning.viewDistance = () => world.viewDistance
  tuning.onPacingChange = change => {
    state.rendererState.world.viewDistanceLimit = change.viewDistanceLimit ?? 0
    console.log(`[adaptive pacing] ${change.reason}`)
  }
  world.onWorldSwitched.push(reset)
  const timer = setInterval(() => {
    if (isStatusVisible()) state.nonReactiveState.world.pacingInfo = statusText()
  }, 500)
  return () => {
    clearInterval(timer)
    tuning.viewDistance = undefined
    tuning.onPacingChange = undefined
  }
}
