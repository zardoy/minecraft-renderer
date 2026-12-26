/**
 * GPU time per frame from WebGPU timestamp queries: what the culling compute, the world render pass and
 * the passes after it (the hand) really cost, which no CPU-side number can tell.
 *
 * Queries add two timestamp writes to every pass, so they only run while something reads them: each
 * `request()` keeps them on for a moment (the F3 overlay polls it). Without the `timestamp-query`
 * feature `supported` is false and nothing is measured.
 */

import { GPUTimer } from 'three/webgpu'
import type * as THREE from 'three/webgpu'

export type GpuTimings = {
  /** All culling compute passes of a frame, ms. */
  cullMs: number
  /** The world render pass (cubes, quads, blend, entities), ms. */
  worldMs: number
  /** Render passes after the world one (first-person hand), ms. */
  overlayMs: number
  /** Frames these are averaged over. */
  frames: number
}

/** What a frame consists of, in this order. */
export type GpuPhase = 'cull' | 'world' | 'overlay'
const PHASES: readonly GpuPhase[] = ['cull', 'world', 'overlay']

/** three's `GPUTimer`: times the passes issued between the two calls; null = no result (device lost). */
type PhaseTimer = { begin(): void; end(): Promise<{ delta: number } | null> }

const KEEP_ON_MS = 2000
const AVERAGE_FRAMES = 20
/** Results come a few frames late; past this many the GPU is behind and frames go unmeasured. */
const MAX_PENDING_FRAMES = 6

export class GpuTimer {
  readonly supported: boolean
  private readonly timers: Record<GpuPhase, PhaseTimer>
  private activeUntil = 0
  private phase: GpuPhase | undefined
  /** Of the frame being recorded; undefined = this frame is not measured. */
  private results: Array<Promise<{ delta: number } | null>> | undefined
  private pendingFrames = 0
  /** The latest measured frames, ms per phase. */
  private samples: number[][] = []

  constructor(renderer: THREE.WebGPURenderer, createTimer: () => PhaseTimer = () => new GPUTimer(renderer)) {
    this.supported = renderer.hasFeature('timestamp-query')
    this.timers = { cull: createTimer(), world: createTimer(), overlay: createTimer() }
  }

  /** Keeps the queries running for the next moments and returns the latest averages (none right after they start). */
  request(now = performance.now()): GpuTimings | undefined {
    this.activeUntil = now + KEEP_ON_MS
    const frames = this.samples.length
    if (frames === 0) return undefined
    const [cullMs, worldMs, overlayMs] = PHASES.map((_, i) => this.samples.reduce((sum, s) => sum + s[i]!, 0) / frames) as [number, number, number]
    return { cullMs, worldMs, overlayMs, frames }
  }

  /** GPU time of a whole frame, ms: null until the first result is in, undefined = can't be measured here. */
  frameMs(): number | null | undefined {
    if (!this.supported) return undefined
    const timings = this.request()
    return timings ? timings.cullMs + timings.worldMs + timings.overlayMs : null
  }

  /** Before the frame's first pass. */
  beginFrame(now = performance.now()): void {
    if (!this.supported) return
    if (this.results) this.endFrame()
    if (now >= this.activeUntil) {
      this.samples = []
      return
    }
    if (this.pendingFrames >= MAX_PENDING_FRAMES) return
    this.results = []
    this.enter('cull')
  }

  /** The passes from here on belong to `phase`. Every measured frame goes through all of them, in order. */
  enter(phase: GpuPhase): void {
    if (!this.results) return
    this.leave()
    this.phase = phase
    this.timers[phase].begin()
  }

  /** After the frame's last pass. */
  endFrame(): void {
    const { results } = this
    if (!results) return
    this.leave()
    this.results = undefined
    if (results.length === PHASES.length) void this.collect(results)
  }

  private leave(): void {
    if (!this.phase) return
    const result = this.timers[this.phase].end()
    result.catch(() => {}) // device lost or renderer disposed mid-read
    this.results!.push(result)
    this.phase = undefined
  }

  private async collect(results: Array<Promise<{ delta: number } | null>>): Promise<void> {
    this.pendingFrames++
    try {
      const timings = await Promise.all(results)
      if (timings.some(t => !t)) return
      this.samples.push(timings.map(t => t!.delta))
      if (this.samples.length > AVERAGE_FRAMES) this.samples.shift()
    } catch {
      // see leave()
    } finally {
      this.pendingFrames--
    }
  }
}
