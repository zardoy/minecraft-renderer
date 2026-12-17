export const WASM_MESHER_BINARY = 'wasm_mesher_bg.wasm'

/**
 * Global a single file build sets in its blob workers: the inlined wasm binary as a `data:` URL
 * (see `singleFileWorkerUrl` in worldrendererCommon.ts), since a blob worker has no URL to resolve
 * the binary against.
 */
export const WASM_MESHER_URL_GLOBAL = '__WASM_MESHER_BINARY_URL__'

/**
 * URL of the mesher wasm binary for a worker. The client copies it next to the worker scripts
 * (mesher.js, lightOwnerWorker.js), so resolve it against the worker's own URL: that keeps it working
 * when the app is hosted under a sub path (e.g. GitHub Pages /repo/), where `/wasm_mesher_bg.wasm` 404s.
 * A worker created from a blob: URL (single file build) has no usable base: it uses the inlined
 * binary when the page handed one over, else the root path.
 */
export const getWasmMesherBinaryUrl = (base = globalThis.location?.href, inlined = (globalThis as Record<string, unknown>)[WASM_MESHER_URL_GLOBAL]): string => {
  if (typeof inlined === 'string' && inlined) return inlined
  if (base && !base.startsWith('blob:')) {
    try {
      return new URL(WASM_MESHER_BINARY, base).href
    } catch {}
  }
  return `/${WASM_MESHER_BINARY}`
}
