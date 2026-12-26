/**
 * Worker scripts of a single file build. There is nothing to load by name there: the client inlines every worker script as
 * `<script id="<name>-worker-code">` (mesher.js -> mesher-worker-code) and the mesher wasm as a base64 JSON string in
 * `<script id="mesher-wasm">`.
 *
 * Only the page can read those elements. A render worker starts workers too (meshers, light engine), so the page hands it their scripts
 * first (`handInlinedWorkers`). They go as Blobs, which are passed by reference, not as text or blob: URLs: a URL made by a page
 * without an origin (file://) is not certain to load in another thread, so each thread makes its own.
 */

import { WASM_MESHER_URL_GLOBAL } from '../wasm-mesher/wasmBinaryUrl'

/** What a render worker may start itself (see `initMesherWorker`). */
const NESTED_WORKERS = ['mesher', 'mesherWasm', 'lightOwnerWorker']
const HANDOVER_MESSAGE = 'inlinedWorkers'

/** One per script and thread, however many workers run it. */
const blobs = new Map<string, Blob>()
const urls = new Map<string, string>()

const scriptName = (workerName: string): string => workerName.replace(/^.*\//, '').replace(/\.js$/, '')
const inlinedText = (id: string): string | null | undefined => (typeof document === 'undefined' ? undefined : document.getElementById(id)?.textContent)

const createBlob = (name: string): Blob => {
  let code = inlinedText(`${name}-worker-code`)
  // single file builds that inline only the legacy mesher: the meshers fall back to it (no wasm, no shader cubes)
  if (!code && name.startsWith('mesher')) code = inlinedText('mesher-worker-code')
  // any other worker (the light engine) fails on start, through the worker's error path, instead of running the mesher's code
  code ||= `throw new Error(${JSON.stringify(`${name}.js is not inlined in this single file build`)})`

  // a blob worker cannot fetch the binary, so it gets it as a `data:` URL in a global (see `getWasmMesherBinaryUrl`)
  const wasm = inlinedText('mesher-wasm')
  const prelude = wasm ? `self.${WASM_MESHER_URL_GLOBAL} = ${JSON.stringify(`data:application/wasm;base64,${JSON.parse(wasm)}`)};\n` : ''
  return new Blob([prelude, code], { type: 'text/javascript' })
}

const getBlob = (name: string): Blob => {
  let blob = blobs.get(name)
  if (!blob) {
    blob = createBlob(name)
    blobs.set(name, blob)
  }
  return blob
}

/** The client inlined this worker's script (page only). */
export const isWorkerInlined = (workerName: string): boolean => !!inlinedText(`${scriptName(workerName)}-worker-code`)

/** blob: URL to start the worker from, or undefined where worker scripts are files next to the app. */
export const inlinedWorkerUrl = (workerName: string): string | undefined => {
  const name = scriptName(workerName)
  // in a render worker the build flag is not set: having been handed scripts is what tells
  if (!process.env.SINGLE_FILE_BUILD && !blobs.has(name)) return undefined
  let url = urls.get(name)
  if (!url) {
    url = URL.createObjectURL(getBlob(name))
    urls.set(name, url)
  }
  return url
}

/** Page side: gives a render worker the scripts it will need. Nothing to do outside single file builds. */
export const handInlinedWorkers = (worker: Pick<Worker, 'postMessage'>): void => {
  if (!process.env.SINGLE_FILE_BUILD) return
  worker.postMessage({ type: HANDOVER_MESSAGE, scripts: Object.fromEntries(NESTED_WORKERS.map(name => [name, getBlob(name)])) })
}

/** Render worker side: takes the message of `handInlinedWorkers`; true if it was one. */
export const receiveInlinedWorkers = (data: any): boolean => {
  if (data?.type !== HANDOVER_MESSAGE) return false
  for (const [name, blob] of Object.entries(data.scripts as Record<string, Blob>)) blobs.set(name, blob)
  return true
}
