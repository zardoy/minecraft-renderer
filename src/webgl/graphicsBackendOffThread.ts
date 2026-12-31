import * as THREE from 'three'
import type { GraphicsBackendLoader } from '../graphicsBackend'
import { createOffThreadBackend } from '../three/offThreadBackend'

function initThreeWorker(onGotMessage: (data: any) => void) {
  // Node environment needs an absolute path, but browser needs the url of the file
  const workerName = 'threeWorker.js'

  let worker: any
  if (process.env.SINGLE_FILE_BUILD) {
    const workerCode = document.getElementById('three-worker-code')!.textContent!
    const blob = new Blob([workerCode], { type: 'text/javascript' })
    worker = new Worker(window.URL.createObjectURL(blob))
  } else {
    worker = new Worker(workerName)
  }

  worker.onmessage = ({ data }) => {
    onGotMessage(data)
  }
  if (worker.on)
    worker.on('message', data => {
      worker.onmessage({ data })
    })
  return worker
}

export const createGraphicsBackendOffThread: GraphicsBackendLoader = async initOptions =>
  createOffThreadBackend(initOptions, { id: 'threejs', displayName: `three.js ${THREE.REVISION}`, startWorker: initThreeWorker }).backend
createGraphicsBackendOffThread.id = 'threejs-off-thread'
createGraphicsBackendOffThread.displayName = 'WebGL Offscreen (experimental)'
createGraphicsBackendOffThread.description = [
  '(UNSTABLE, DO NOT USE ON ANDROID).',
  'three.js on WebGL2 in a worker with an OffscreenCanvas: the world renders off the main thread.',
  'Slightly higher power and RAM usage.',
  'More stable FPS (mid-range devices), but possible inputlag if TPS is low.',
  'On low-end devices it might result in device throttling and stuttering.'
].join(' ')

export const isOffthreadRendererSupported = () => {
  // check if toOffscreenCanvas is supported
  return 'OffscreenCanvas' in window && 'transferControlToOffscreen' in HTMLCanvasElement.prototype && !process.env.SINGLE_FILE_BUILD_MODE
}
