/**
 * Render worker of the "WebGPU Offscreen" backend: the same `WebGPUBackend` as on the page, with an OffscreenCanvas from the page.
 * The page side is `graphicsBackendWebGPUOffThread.ts`; bundled to `dist/webgpuWorker.js` by `scripts/buildThreeWorker.mjs`.
 */

import '../three/workerMcData'
import * as THREE from 'three/webgpu'
import { Vec3 } from 'vec3'

import type { DisplayWorldOptions, GraphicsInitOptions } from '../graphicsBackend'
import type { UpdateCameraOptions } from '../graphicsBackend/types'
import { createWorkerProxy, restoreTransferred } from '../lib/workerProxy'
import { ResourcesManager } from '../resourcesManager'
import type { MenuBackgroundOptions } from '../three/menuBackground/types'
import { WorldViewWorker } from '../worldView'
import { WorkerFrameReporter } from '../three/documentRenderer'
import { detectWebGpuSupport } from './capabilities'
import { WebGPUBackend } from './graphicsBackendWebGPU'
import type { CanvasSize, FrameStatsPanel, WebGPUBackendHost } from './backendHost'

// On the page the three.js backend's module does this for both renderers; it is not part of this bundle.
THREE.ColorManagement.enabled = false
;(globalThis as any).THREE = THREE

/** The FPS strip is on the page: this only sends it the frame times. */
class WorkerFrameStats implements FrameStatsPanel {
  private readonly reporter = new WorkerFrameReporter()
  private visible = false

  setVisibility(level: number): void {
    this.visible = level > 0
    if (!this.visible) this.reporter.reset()
  }

  markStart(): void {
    if (this.visible) this.reporter.begin()
  }

  markEnd(): void {
    if (this.visible) this.reporter.end()
  }

  dispose(): void {}
}

let backend: WebGPUBackend | undefined
let host: WebGPUBackendHost | undefined
let size: CanvasSize = { width: 1, height: 1, pixelRatio: 1 }

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Results of `init` and `startWorld`: a rejected promise would never reach the page (see `createWorkerProxy`). */
export type WorkerCallResult = { error?: string }

export type WebGPUWorkerProxy = typeof workerProxy
const workerProxy = createWorkerProxy({
  async init(initOptionsArg: GraphicsInitOptions, canvas: OffscreenCanvas): Promise<WorkerCallResult> {
    host = {
      openCanvas: () => canvas,
      closeCanvas() {},
      getSize: () => size,
      createStats: () => new WorkerFrameStats()
    }
    backend = new WebGPUBackend(restoreTransferred(initOptionsArg, [], globalThis as unknown as Worker), host)
    const support = await detectWebGpuSupport()
    return support.supported ? {} : { error: support.reason }
  },
  updateSizeExternal(width: number, height: number, pixelRatio: number) {
    size = { width, height, pixelRatio }
    host?.onResize?.()
  },
  async startMenuBackground(optionsArg?: MenuBackgroundOptions) {
    await backend?.startMenuBackground(restoreTransferred(optionsArg ?? {}, [ResourcesManager], globalThis as unknown as Worker))
  },
  async startWorld(optionsArg: DisplayWorldOptions): Promise<WorkerCallResult> {
    try {
      const options: DisplayWorldOptions = restoreTransferred(optionsArg, [ResourcesManager, WorldViewWorker], globalThis as unknown as Worker)
      ;(globalThis as any).resourcesManager = options.resourcesManager
      await backend!.startWorld(options)
      return {}
    } catch (err) {
      console.error('[webgpu worker] failed to start the world', err)
      return { error: messageOf(err) }
    }
  },
  disconnect() {
    backend?.disconnect()
  },
  setRendering(rendering: boolean) {
    backend?.setRendering(rendering)
  },
  updateCamera(pos: { x: number; y: number; z: number } | null, yaw: number, pitch: number, options?: UpdateCameraOptions) {
    backend?.updateCamera(pos ? new Vec3(pos.x, pos.y, pos.z) : null, yaw, pitch, options)
  },
  // before the world is there the page side of the blocking backend has no methods either: the call is dropped
  async callBackendMethod(method: string, ...args: any[]): Promise<any> {
    return backend?.backendMethods?.[method]?.(...args)
  },
  async getDebugOverlay() {
    const overlay = backend?.getDebugOverlay()
    return overlay ?? {}
  }
})
