/**
 * GPU time per frame from WebGPU timestamp queries: what the culling compute, the world render pass and
 * the passes after it (the hand) really cost, which no CPU-side number can tell.
 *
 * Queries add two timestamp writes to every pass, so they only run while something reads them: each
 * `request()` keeps them on for a moment (the F3 overlay polls it). Without the `timestamp-query`
 * feature `supported` is false and nothing is measured.
 */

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

/** The parts of three's timestamp query pool this uses (it has no public per-pass API). */
type QueryPool = { resolveQueriesAsync(): Promise<number>; timestamps: Map<string, number> }
type TimestampBackend = { trackTimestamp: boolean; timestampQueryPool: { render: QueryPool | null; compute: QueryPool | null } }

const KEEP_ON_MS = 2000
/** three's pool holds 1024 passes; a frame has fewer than 10. */
const RESOLVE_EVERY_FRAMES = 20

const frameOf = (uid: string): string => uid.slice(uid.lastIndexOf(':') + 1)

/** Averages per-pass durations (three's uids `<type>:<call>:<context>:f<frame>`, in call order) into per-frame costs. */
export function summarizeTimestamps(compute: Iterable<[string, number]>, render: Iterable<[string, number]>): GpuTimings | undefined {
  let cull = 0
  let world = 0
  let overlay = 0
  const frames = new Set<string>()
  for (const [, ms] of compute) cull += ms
  for (const [uid, ms] of render) {
    const frame = frameOf(uid)
    // the world is always the first render of a frame
    if (frames.has(frame)) overlay += ms
    else {
      frames.add(frame)
      world += ms
    }
  }
  const n = frames.size
  if (n === 0) return undefined
  return { cullMs: cull / n, worldMs: world / n, overlayMs: overlay / n, frames: n }
}

export class GpuTimer {
  readonly supported: boolean
  private readonly backend: TimestampBackend
  private activeUntil = 0
  private frame = 0
  private resolving = false
  private last: GpuTimings | undefined

  constructor(renderer: THREE.WebGPURenderer) {
    this.backend = renderer.backend as unknown as TimestampBackend
    this.supported = renderer.hasFeature('timestamp-query')
    this.backend.trackTimestamp = false
  }

  /** Keeps the queries running for the next moments and returns the latest averages (none right after they start). */
  request(now = performance.now()): GpuTimings | undefined {
    this.activeUntil = now + KEEP_ON_MS
    return this.last
  }

  /** Before the frame's first pass. */
  beginFrame(now = performance.now()): void {
    if (!this.supported) return
    const active = now < this.activeUntil
    if (!active && this.backend.trackTimestamp) this.last = undefined
    this.backend.trackTimestamp = active
  }

  /** After the frame's last pass. */
  endFrame(): void {
    if (!this.supported || !this.backend.trackTimestamp || this.resolving) return
    if (++this.frame % RESOLVE_EVERY_FRAMES === 0) void this.resolve()
  }

  private async resolve(): Promise<void> {
    const { render, compute } = this.backend.timestampQueryPool
    if (!render) return
    this.resolving = true
    try {
      await Promise.all([render.resolveQueriesAsync(), compute?.resolveQueriesAsync()])
      this.last = summarizeTimestamps(compute?.timestamps ?? [], render.timestamps) ?? this.last
      // three keeps every pass it ever timed
      render.timestamps.clear()
      compute?.timestamps.clear()
    } catch {
      // device lost or renderer disposed mid-read
    } finally {
      this.resolving = false
    }
  }
}
