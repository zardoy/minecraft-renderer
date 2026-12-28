/**
 * WebGPU in a worker with an OffscreenCanvas: culling uploads, entities and draw calls leave the main thread to input and UI.
 *
 * Everything but the worker script and the F3 overlay is the page side of the WebGL off-thread backend (`createOffThreadBackend`);
 * the renderer itself is the blocking backend's (`webgpuWorker.ts`).
 */

import type { GraphicsBackend, GraphicsBackendLoader, GraphicsInitOptions } from '../graphicsBackend'
import { isWorkerInlined, startWorker } from '../lib/inlinedWorkers'
import { createOffThreadBackend } from '../three/graphicsBackendOffThread'
import { detectWebGpuSupport } from './capabilities'
import { createOverlayReader } from './overlayReader'
import type { WebGPUWorkerProxy, WorkerCallResult } from './webgpuWorker'

const WORKER_SCRIPT = 'webgpuWorker.js'

/** Why it can't run here, or undefined. */
async function unsupportedReason(): Promise<string | undefined> {
  if (process.env.SINGLE_FILE_BUILD && !isWorkerInlined(WORKER_SCRIPT)) return 'this single file build does not include the render worker'
  if (typeof OffscreenCanvas === 'undefined' || !('transferControlToOffscreen' in HTMLCanvasElement.prototype)) return 'the browser has no OffscreenCanvas'
  const support = await detectWebGpuSupport()
  return support.supported ? undefined : support.reason
}

const createGraphicsBackendWebGPUOffThread: GraphicsBackendLoader = async (initOptions: GraphicsInitOptions): Promise<GraphicsBackend> => {
  const fail = (reason: string): never => {
    const error = new Error(`WebGPU offscreen backend unavailable: ${reason}`)
    initOptions.callbacks.displayCriticalError(error)
    throw error
  }

  const reason = await unsupportedReason()
  if (reason) fail(reason)

  const { backend, worker, proxy, initResult } = createOffThreadBackend(initOptions, {
    id: 'webgpu-off-thread',
    displayName: 'WebGPU Offscreen',
    startWorker(onMessage) {
      const worker = startWorker(WORKER_SCRIPT)
      worker.onmessage = ({ data }) => onMessage(data)
      return worker
    }
  })

  // a missing worker script (the app did not copy it) only shows as an error event; WebGPU can also be missing in workers alone
  const scriptError = new Promise<WorkerCallResult>(resolve => {
    worker.addEventListener('error', event => resolve({ error: `${WORKER_SCRIPT} did not start${event.message ? `: ${event.message}` : ''}` }), { once: true })
  })
  const { error } = await Promise.race([Promise.resolve(initResult as PromiseLike<WorkerCallResult>), scriptError])
  if (error) {
    backend.disconnect()
    fail(error)
  }

  const workerProxy = proxy as unknown as WebGPUWorkerProxy['__workerProxy']
  backend.getDebugOverlay = createOverlayReader(() => workerProxy.getDebugOverlay())
  return backend
}

createGraphicsBackendWebGPUOffThread.id = 'webgpu-off-thread'
createGraphicsBackendWebGPUOffThread.displayName = 'WebGPU Offscreen (experimental)'
createGraphicsBackendWebGPUOffThread.description = [
  'WebGPU in a worker with an OffscreenCanvas: the same renderer as WebGPU Blocking, off the main thread.',
  'Requires WebGPU in workers (Chrome / Edge 113+, Safari 26).'
].join(' ')

export default createGraphicsBackendWebGPUOffThread
export { createGraphicsBackendWebGPUOffThread }
