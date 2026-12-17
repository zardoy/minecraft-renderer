import { describe, expect, it } from 'vitest'
import { getWasmMesherBinaryUrl } from './wasmBinaryUrl'

describe('getWasmMesherBinaryUrl', () => {
  it('resolves next to the worker script under a sub path', () => {
    expect(getWasmMesherBinaryUrl('https://example.github.io/games/minecraft/mesher.js')).toBe('https://example.github.io/games/minecraft/wasm_mesher_bg.wasm')
    expect(getWasmMesherBinaryUrl('https://example.github.io/games/minecraft/lightOwnerWorker.js?v=1')).toBe(
      'https://example.github.io/games/minecraft/wasm_mesher_bg.wasm'
    )
  })

  it('resolves at the root for a root deployment', () => {
    expect(getWasmMesherBinaryUrl('https://mcraft.fun/mesher.js')).toBe('https://mcraft.fun/wasm_mesher_bg.wasm')
  })

  it('uses the binary a single file build inlined, whatever the base', () => {
    const inlined = 'data:application/wasm;base64,AGFzbQEAAAA='
    expect(getWasmMesherBinaryUrl('blob:null/0f1e2d3c', inlined)).toBe(inlined)
    expect(getWasmMesherBinaryUrl('https://mcraft.fun/mesher.js', inlined)).toBe(inlined)
  })

  it('keeps the root path when there is no usable base', () => {
    expect(getWasmMesherBinaryUrl('blob:https://mcraft.fun/0f1e2d3c')).toBe('/wasm_mesher_bg.wasm')
    expect(getWasmMesherBinaryUrl('')).toBe('/wasm_mesher_bg.wasm')
  })
})
