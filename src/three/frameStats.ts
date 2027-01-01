import Stats from 'stats.js'
import StatsGl from 'stats-gl'
import { FrameTimeline } from '../lib/ui/frameTimeline'

export interface FrameTimingEvent {
  type: 'frameStart' | 'frameEnd' | 'cameraUpdate' | 'frameDisplay'
  timestamp: number
  duration?: number
}

/** Below this page width (phones in portrait) the stats strip is shorter: the top corner is shared with the game's own buttons. */
const NARROW_PAGE_PX = 520

/** The client turns the whole page (`body`) on a phone held upright: then its layout width is the long side of the window. */
const pageWidth = () => document.body?.clientWidth || window.innerWidth

export const timelineSize = (denseMode: boolean) => {
  if (typeof window !== 'undefined' && pageWidth() < NARROW_PAGE_PX) return { width: 96, height: 24 }
  return { width: 128, height: denseMode ? 24 : 30 }
}

/** Message type of the frame batches the off-thread renderer's worker posts to the page (see `WorkerFrameReporter`). */
export const WORKER_FRAME_TIMES = 'workerFrameTimes'

/**
 * The off-thread renderer has no DOM for the FPS bar: the worker records each frame's interval and CPU time and posts them to the page
 * about every 100 ms, where the same bar draws them (graphicsBackendOffThread).
 */
export class WorkerFrameReporter {
  private frames: number[] = []
  private lastStart = 0
  private frameStart = 0
  private lastFlush = 0

  begin() {
    const now = performance.now()
    this.frameStart = now
    if (this.lastStart) this.frames.push(now - this.lastStart, 0)
    this.lastStart = now
  }

  end() {
    const now = performance.now()
    if (this.frames.length > 0) this.frames[this.frames.length - 1] = now - this.frameStart
    if (now - this.lastFlush < 100 || this.frames.length === 0) return
    this.lastFlush = now
    const batch = Float32Array.from(this.frames)
    this.frames = []
    // eslint-disable-next-line no-restricted-globals
    ;(self as unknown as Worker).postMessage({ type: WORKER_FRAME_TIMES, frames: batch }, [batch.buffer])
  }

  /** stats were hidden: the gap must not read as one long frame */
  reset() {
    this.lastStart = 0
    this.frames = []
  }
}

/** FPS strip in the top right corner, plus the JS heap and GPU panels at the advanced level. The WebGPU backend uses it too, without the GPU panel. */
export class TopRightStats {
  private readonly timeline: FrameTimeline
  private readonly onResize = () => {
    const { width, height } = timelineSize(this.denseMode)
    this.timeline.resize(width, height)
    // the memory panel sits left of the strip
    this.stats2.dom.style.right = `${width}px`
  }
  private readonly stats2: Stats
  /** stats-gl reads GPU time through a WebGL context: absent for a WebGPU canvas */
  private readonly statsGl: StatsGl | undefined
  private total = 0
  private level = 0
  private readonly denseMode: boolean

  constructor(
    private readonly canvas: HTMLCanvasElement,
    initialStatsVisible = 0,
    opts: { gpuPanel?: boolean } = {}
  ) {
    this.stats2 = new Stats()
    this.statsGl = opts.gpuPanel === false ? undefined : new StatsGl({ minimal: true })
    this.stats2.showPanel(2)
    this.denseMode = (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') || (typeof window !== 'undefined' && window.innerHeight < 500)

    const size = timelineSize(this.denseMode)
    this.timeline = new FrameTimeline(size.width, size.height)
    this.initStats(size.width)
    this.setVisibility(initialStatsVisible)
    window.addEventListener('resize', this.onResize)
  }

  private addStat(dom: HTMLElement, size = 80, keepSize = false) {
    dom.style.position = 'absolute'
    if (this.denseMode && !keepSize) dom.style.height = '12px'
    dom.style.overflow = 'hidden'
    // Stats overlays must never eat clicks meant for the game/UI underneath.
    dom.style.pointerEvents = 'none'
    dom.style.left = ''
    dom.style.top = '0'
    dom.style.right = `${this.total}px`
    if (!keepSize) dom.style.width = `${size}px`
    dom.style.zIndex = '1'
    dom.style.opacity = '0.8'
    const hasAppContainer = document.getElementById('corner-indicator-stats')
    const container = hasAppContainer ?? document.body
    if (hasAppContainer) {
      dom.style.position = 'relative'
    }
    container.appendChild(dom)
    this.total += size
  }

  private initStats(timelineWidth: number) {
    const hasRamPanel = this.stats2.dom.children.length === 3

    this.addStat(this.timeline.dom, timelineWidth, true)
    if (hasRamPanel) {
      this.addStat(this.stats2.dom)
    }

    if (!this.statsGl) return
    this.statsGl.init(this.canvas)
    this.statsGl.container.style.display = 'flex'
    this.statsGl.container.style.pointerEvents = 'none'
    this.statsGl.container.style.justifyContent = 'flex-end'

    let i = 0
    for (const _child of this.statsGl.container.children) {
      const child = _child as HTMLElement
      if (i++ === 0) {
        child.style.display = 'none'
      }
      child.style.position = ''
    }
  }

  setVisibility(level: number) {
    this.level = level
    const visible = level > 0
    if (visible) {
      this.timeline.setVisible(true)
      // the JS heap panel floats loose on phones: there the heap number is in the advanced stats' "smooth" line instead
      const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
      this.stats2.dom.style.display = level >= 2 && !touch ? 'block' : 'none'
      if (this.statsGl) this.statsGl.container.style.display = level >= 2 ? 'block' : 'none'
    } else {
      this.timeline.setVisible(false)
      this.stats2.dom.style.display = 'none'
      if (this.statsGl) this.statsGl.container.style.display = 'none'
    }
  }

  markStart() {
    this.timeline.begin()
    // the other two panels only show in the advanced level: skip their per-frame work otherwise
    if (this.level < 2) return
    this.stats2.begin()
    this.statsGl?.begin()
  }

  markEnd() {
    this.timeline.end()
    if (this.level < 2) return
    this.stats2.end()
    if (!this.statsGl) return
    this.statsGl.end()
    // stats-gl adds two performance marks and a measure every frame and never clears them:
    // the browser keeps all of them (~650k entries per hour of play, tens of MB, it was a big part of long-session memory growth)
    performance.clearMarks('cpu-started')
    performance.clearMarks('cpu-finished')
    performance.clearMeasures('cpu-duration')
  }

  dispose() {
    window.removeEventListener('resize', this.onResize)
    this.timeline.dom.remove()
    this.stats2.dom.remove()
    this.statsGl?.container.remove()
  }
}
