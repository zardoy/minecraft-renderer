/**
 * Where the WebGPU backend runs: on the page (its own canvas element, the window's size, the FPS strip) or in a render worker
 * (a canvas and a size that come from the page, frame times that go back to it). See `webgpuWorker.ts` for the worker one.
 */

import { TopRightStats } from '../three/documentRenderer'

export type CanvasSize = { width: number; height: number; pixelRatio: number }

export type FrameStatsPanel = Pick<TopRightStats, 'setVisibility' | 'markStart' | 'markEnd' | 'dispose'>

export interface WebGPUBackendHost {
  /** Before the renderer is created, once per world. */
  openCanvas(): HTMLCanvasElement | OffscreenCanvas
  /** After the renderer is disposed; also called with no canvas open. */
  closeCanvas(): void
  /** CSS pixels and the device pixel ratio. */
  getSize(): CanvasSize
  /** Set by the backend: the size `getSize` returns has changed. */
  onResize?: () => void
  createStats(initialLevel: number | undefined): FrameStatsPanel
}

export function createPageHost(): WebGPUBackendHost {
  let canvas: HTMLCanvasElement | undefined
  const handleResize = () => host.onResize?.()
  const host: WebGPUBackendHost = {
    openCanvas() {
      canvas = document.createElement('canvas')
      canvas.id = 'viewer-canvas'
      document.body.append(canvas)
      globalThis.addEventListener('resize', handleResize, { passive: true })
      return canvas
    },
    closeCanvas() {
      globalThis.removeEventListener('resize', handleResize)
      canvas?.remove()
      canvas = undefined
    },
    getSize: () => ({ width: globalThis.innerWidth, height: globalThis.innerHeight, pixelRatio: globalThis.devicePixelRatio }),
    createStats: initialLevel => new TopRightStats(canvas!, initialLevel, { gpuPanel: false })
  }
  return host
}
