export const WASM_MESHER_BINARY = 'wasm_mesher_bg.wasm'

/**
 * URL of the mesher wasm binary for a worker. The client copies it next to the worker scripts
 * (mesher.js, lightOwnerWorker.js), so resolve it against the worker's own URL: that keeps it working
 * when the app is hosted under a sub path (e.g. GitHub Pages /repo/), where `/wasm_mesher_bg.wasm` 404s.
 * A worker created from a blob: URL (single file build) has no usable base, so it keeps the root path.
 */
export const getWasmMesherBinaryUrl = (base = globalThis.location?.href): string => {
  if (base && !base.startsWith('blob:')) {
    try {
      return new URL(WASM_MESHER_BINARY, base).href
    } catch {}
  }
  return `/${WASM_MESHER_BINARY}`
}
