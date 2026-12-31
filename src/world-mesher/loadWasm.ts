import { getWasmMesherBinaryUrl } from '../wasm-mesher/wasmBinaryUrl'

export type WasmModule = typeof import('../wasm-mesher/runtime-build/wasm_mesher.js')

let loading: Promise<WasmModule> | undefined

/** The Rust half of the world and of the mesher. One instance per worker. */
export const loadWasm = (): Promise<WasmModule> => {
  loading ??= (async () => {
    const wasm = await import('../wasm-mesher/runtime-build/wasm_mesher.js')
    await wasm.default({ module_or_path: getWasmMesherBinaryUrl() })
    return wasm
  })()
  return loading
}

/** After a panic the memory of the module cannot be trusted: the worker has to be replaced. */
export const isPanic = (error: unknown) => error instanceof WebAssembly.RuntimeError

export const describeError = (error: unknown) => (error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error))
