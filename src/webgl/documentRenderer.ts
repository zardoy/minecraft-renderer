/**
 * DocumentRenderer - Manages Three.js WebGLRenderer and render loop.
 *
 * Features:
 * - Automatic canvas sizing with resize event optimization
 * - FPS limiting support
 * - Stats overlay (optional)
 * - Timeout-based rendering option for background tabs
 */

import * as THREE from 'three'
import * as tween from '@tweenjs/tween.js'
import type { GraphicsBackendConfig, GraphicsInitOptions } from '../graphicsBackend/types'
import { gpuPreferenceToWebGLPowerPreference } from '../three/menuBackground/gpuPreference'
import { WorldRendererConfig } from '../graphicsBackend'
import { releaseWebGLRenderer } from '../lib/webglLifecycle'
import { FrameTuning } from '../three/frameTuning'
import { TopRightStats, WorkerFrameReporter, type FrameTimingEvent } from '../three/frameStats'
import { addCanvasToPage, getPageSize } from '../three/pageCanvas'
import { isWebWorker } from '../lib/simpleUtils'
import { isWeakMobileGpu, readGpuRenderer } from '../graphicsBackend/gpuTier'

// ============================================================================
// Types (co-located with implementation)
// ============================================================================

export type { GraphicsBackendConfig }

export interface NonReactiveState {
  fps: number
  worstRenderTime: number
  avgRenderTime: number
  world: {
    chunksLoadedCount: number
    chunksTotalNumber: number
  }
  renderer: {
    timeline: {
      live: FrameTimingEvent[]
      frozen: FrameTimingEvent[]
      lastSecond: FrameTimingEvent[]
    }
  }
}

// GraphicsInitOptions is now imported from ../graphicsBackend/types

export interface ThreeRendererMainData {
  canvas: OffscreenCanvas
}

// ============================================================================
// DocumentRenderer - Core rendering loop manager
// ============================================================================

export class DocumentRenderer {
  canvas!: HTMLCanvasElement | OffscreenCanvas
  readonly renderer: THREE.WebGLRenderer
  private animationFrameId?: number
  readonly timeoutId?: number
  /** frame limit, Auto resolution, Auto smoothness; the world start connects its render distance (`startWorldTuning`) */
  readonly tuning = new FrameTuning(() => this.config)

  // Size tracking - optimized to only update on resize
  private previousCanvasWidth = 0
  private previousCanvasHeight = 0
  private currentWidth = 0
  private currentHeight = 0
  private pendingResize = false

  private renderedFps = 0
  private fpsInterval: any
  private externalDevicePixelRatio: number | undefined
  private pixelRatioDirty = false
  /** pixel ratio to apply in the next `sizeUpdated` (see `updatePixelRatio`) */
  private pendingPixelRatio: number | undefined
  private readonly stats: TopRightStats | undefined
  private readonly workerFrames = isWebWorker ? new WorkerFrameReporter() : undefined
  private paused = false
  disconnected = false

  // Render hooks
  preRender = () => {}
  render = (sizeChanged: boolean) => {}
  postRender = () => {}
  sizeChanged = () => {}

  droppedFpsPercentage = 0
  config: GraphicsBackendConfig
  onRender: Array<(sizeChanged: boolean) => void> = []
  inWorldRenderingConfig: WorldRendererConfig | undefined
  public nonReactiveState: NonReactiveState | undefined

  constructor(
    public initOptions: GraphicsInitOptions,
    public externalCanvas?: OffscreenCanvas,
    mainData?: ThreeRendererMainData
  ) {
    this.config = initOptions.config

    // Handle canvas creation/transfer based on context
    if (externalCanvas) {
      this.canvas = externalCanvas
    } else {
      this.addToPage()
    }

    try {
      const rendererOptions = initOptions.getRendererOptions?.()
      const gpuPreference = rendererOptions?.gpuPreference ?? 'default'
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas as HTMLCanvasElement,
        // only screenshots read the canvas back; without it the browser may discard the frame after compositing (cheaper on tiled mobile GPUs)
        preserveDrawingBuffer: rendererOptions?.preserveDrawingBuffer ?? true,
        // Plain depth. A logarithmic depth buffer writes gl_FragDepth in every fragment, which turns off early depth rejection and the hidden-surface
        // removal of tiled mobile GPUs: on a Mali-G57 it cost about 2/3 of the frame rate (7 -> 19 FPS at spawn). Near 0.1 / far 1000 with
        // 24-bit depth is precise enough for the view distances used (about 2 cm at 200 blocks).
        logarithmicDepthBuffer: false,
        powerPreference: gpuPreferenceToWebGLPowerPreference(gpuPreference)
      })
    } catch (err: any) {
      initOptions.callbacks.displayCriticalError(new Error(`Failed to create WebGL context, not possible to render (restart browser): ${err.message}`))
      throw err
    }

    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    if (isWeakMobileGpu(readGpuRenderer(this.renderer.getContext()))) this.tuning.startBelowFullResolution()

    if (!externalCanvas) {
      this.updatePixelRatio()
      // Setup resize listener - only update size on actual resize events
      this.setupResizeListener()
    }

    this.sizeUpdated()
    // Initialize previous dimensions
    this.previousCanvasWidth = this.canvas.width
    this.previousCanvasHeight = this.canvas.height

    const supportsWebGL2 = 'WebGL2RenderingContext' in globalThis
    // Only initialize stats and DOM-related features in main thread (not worker)
    if (!externalCanvas && supportsWebGL2 && !isWebWorker) {
      this.stats = new TopRightStats(this.canvas as HTMLCanvasElement, this.config.statsVisible)
    }

    this.setupFpsTracking()
    this.startRenderLoop()
  }

  /**
   * Setup resize event listener for optimized size updates.
   * Only reads document.body dimensions when resize event fires.
   */
  private setupResizeListener(): void {
    if (typeof window === 'undefined') return

    let resizeTimeout: ReturnType<typeof setTimeout> | undefined

    const handleResize = () => {
      // Debounce resize to avoid excessive updates
      if (resizeTimeout) {
        clearTimeout(resizeTimeout)
      }
      resizeTimeout = setTimeout(() => {
        this.pendingResize = true
      }, 16) // ~60fps debounce
    }

    window.addEventListener('resize', handleResize, { passive: true })
  }

  /** pixel ratio at full resolution: the device ratio after the `maxPixelRatio` cap */
  basePixelRatio(): number {
    // WebGL1 has issues with high pixel ratio
    if (!this.renderer.capabilities.isWebGL2) return 1
    return this.tuning.basePixelRatio(this.externalDevicePixelRatio ?? (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1))
  }

  updatePixelRatio(): void {
    if (typeof window === 'undefined' && this.externalDevicePixelRatio === undefined) return
    const pixelRatio = this.tuning.pixelRatio(this.basePixelRatio())
    if (pixelRatio === (this.pendingPixelRatio ?? this.renderer.getPixelRatio())) return
    // Applied by the next frame right before it renders. Setting it here resized the canvas at once, which clears it: called after a frame
    // was drawn (adaptive resolution, the 1 s timer), the browser showed that cleared canvas, a frame of page background (gray flash).
    this.pendingPixelRatio = pixelRatio
    // the render targets that follow the canvas size (post processing, shadows of the screen) get the sizeChanged frame
    this.pixelRatioDirty = true
  }

  sizeUpdated(): void {
    if (this.pendingPixelRatio !== undefined) {
      // setPixelRatio resizes the canvas too; setSize below then keeps it
      if (this.pendingPixelRatio !== this.renderer.getPixelRatio()) this.renderer.setPixelRatio(this.pendingPixelRatio)
      this.pendingPixelRatio = undefined
    }
    this.renderer.setSize(this.currentWidth, this.currentHeight, false)
  }

  private addToPage(): void {
    this.canvas = addCanvasToPage()
    // Initial size read
    this.updateCanvasSize()
  }

  /**
   * Update size from external source (for worker/offscreen scenarios).
   */
  updateSizeExternal(newWidth: number, newHeight: number, pixelRatio: number): void {
    this.currentWidth = newWidth
    this.currentHeight = newHeight
    this.externalDevicePixelRatio = pixelRatio
    this.updatePixelRatio()
    this.sizeUpdated()
  }

  /**
   * Update canvas size from document body.
   * Only called when pendingResize is true (after resize event).
   */
  private updateCanvasSize(): void {
    if (this.externalCanvas) return
    if (typeof document === 'undefined') return

    // Only read body dimensions when we know a resize occurred
    const { width, height } = getPageSize()
    this.currentWidth = width
    this.currentHeight = height
  }

  private setupFpsTracking(): void {
    let max = 0
    this.fpsInterval = setInterval(() => {
      if (max > 0) {
        this.droppedFpsPercentage = this.renderedFps / max
      }
      max = Math.max(this.renderedFps, max)
      if (this.nonReactiveState) {
        this.nonReactiveState.fps = this.renderedFps
      }
      this.renderedFps = 0
      // follows the resolution option and devicePixelRatio changes (browser zoom, another monitor)
      this.updatePixelRatio()
    }, 1000)
  }

  /** What the automatic settings do now, see `FrameTuning.statusText`. */
  pacingStatusText(): string {
    return this.tuning.statusText(this.renderer.getPixelRatio())
  }

  private startRenderLoop(): void {
    const animate = (rafTime?: number) => {
      if (this.disconnected) return

      // Schedule next frame based on rendering mode
      if (this.config.timeoutRendering) {
        const targetFps = this.config.fpsLimit ? Math.min(this.config.fpsLimit, 60) : 60
        const timeoutMs = 1000 / targetFps
        ;(this as any).timeoutId = setTimeout(animate, timeoutMs)
      } else {
        this.animationFrameId = requestAnimationFrame(animate)
      }

      if (this.paused || (this.renderer.xr.isPresenting && !this.inWorldRenderingConfig?.vrPageGameRendering)) {
        this.tuning.skipFrame()
        return
      }

      // FPS limit (requestAnimationFrame mode), see frameLimiter.ts
      if (!this.tuning.shouldRender(rafTime ?? performance.now())) {
        return
      }

      this.tuning.beginFrame(performance.now())

      let sizeChanged = false

      // Only update canvas size if a resize event occurred
      if (this.pendingResize) {
        this.updateCanvasSize()
        this.pendingResize = false
      }

      if (this.pixelRatioDirty || this.previousCanvasWidth !== this.currentWidth || this.previousCanvasHeight !== this.currentHeight) {
        this.previousCanvasWidth = this.currentWidth
        this.previousCanvasHeight = this.currentHeight
        this.pixelRatioDirty = false
        this.sizeUpdated()
        sizeChanged = true
      }

      this.frameRender(sizeChanged, rafTime)

      if (this.tuning.endFrame(performance.now(), this.basePixelRatio())) this.updatePixelRatio()

      // Update stats visibility each frame (main thread only)
      if (this.config.statsVisible !== undefined) {
        this.stats?.setVisibility(this.config.statsVisible)
      }
    }

    animate()
  }

  /** Time of the animation frame being drawn: frames start their work at uneven times, but are shown at even ones. */
  frameTime = 0

  frameRender(sizeChanged: boolean, frameTime = performance.now()): void {
    this.frameTime = frameTime
    this.preRender()
    this.stats?.markStart()
    const reportFrames = this.workerFrames && (this.config.statsVisible ?? 0) > 0
    if (reportFrames) this.workerFrames!.begin()
    else this.workerFrames?.reset()
    tween.update()

    if (!(globalThis as any).freezeRender) {
      this.render(sizeChanged)
    }

    for (const fn of this.onRender) {
      fn(sizeChanged)
    }

    this.renderedFps++
    this.stats?.markEnd()
    if (reportFrames) this.workerFrames!.end()
    this.postRender()
  }

  setPaused(paused: boolean): void {
    this.paused = paused
  }

  dispose(): void {
    this.disconnected = true

    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId)
    }
    if (this.timeoutId) {
      clearTimeout(this.timeoutId)
    }
    clearInterval(this.fpsInterval)
    this.stats?.dispose()
    releaseWebGLRenderer(this.renderer)
  }
}
