import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The module keeps what it was handed: every test (and each "thread" in it) gets its own copy. */
const loadThread = async () => {
  vi.resetModules()
  return import('./inlinedWorkers')
}

const stubPage = (elements: Record<string, string>) => {
  vi.stubEnv('SINGLE_FILE_BUILD', 'true')
  vi.stubGlobal('document', { getElementById: (id: string) => (id in elements ? { textContent: elements[id] } : null) })
}
const stubRenderWorker = () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
}

let created: Blob[]
beforeEach(() => {
  created = []
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => `blob:null/${created.push(blob as Blob)}`)
})
afterEach(() => {
  vi.restoreAllMocks()
  stubRenderWorker()
})

const PAGE = {
  'mesher-worker-code': 'legacy()',
  'mesherWasm-worker-code': 'wasmMesher()',
  'lightOwnerWorker-worker-code': 'light()',
  'mesher-wasm': '"AGFzbQ=="'
}

describe('inlined workers', () => {
  it('leaves worker names alone outside single file builds', async () => {
    const { inlinedWorkerUrl, handInlinedWorkers } = await loadThread()
    const worker = { postMessage: vi.fn() }
    handInlinedWorkers(worker)
    expect(inlinedWorkerUrl('mesherWasm.js')).toBeUndefined()
    expect(worker.postMessage).not.toHaveBeenCalled()
  })

  it('makes one blob per script, with the wasm binary in front of it', async () => {
    stubPage(PAGE)
    const { inlinedWorkerUrl } = await loadThread()
    expect(inlinedWorkerUrl('mesherWasm.js')).toBe(inlinedWorkerUrl('/app/mesherWasm.js'))
    expect(created).toHaveLength(1)
    expect(await created[0]!.text()).toBe('self.__WASM_MESHER_BINARY_URL__ = "data:application/wasm;base64,AGFzbQ==";\nwasmMesher()')
  })

  it('a render worker starts its workers from the scripts the page handed over', async () => {
    stubPage(PAGE)
    const page = await loadThread()
    const worker = { postMessage: vi.fn() }
    page.handInlinedWorkers(worker)

    stubRenderWorker()
    const renderWorker = await loadThread()
    expect(renderWorker.receiveInlinedWorkers({ type: 'mcData' })).toBe(false)
    expect(renderWorker.receiveInlinedWorkers(worker.postMessage.mock.calls[0]![0])).toBe(true)
    for (const [name, code] of Object.entries({ 'mesher.js': 'legacy()', 'mesherWasm.js': 'wasmMesher()', 'lightOwnerWorker.js': 'light()' })) {
      expect(renderWorker.inlinedWorkerUrl(name)).toMatch(/^blob:/)
      expect((await created.at(-1)!.text()).split('\n').at(-1)).toBe(code)
    }
  })

  it('falls back to the legacy mesher for meshers only; a script that is missing says so when it starts', async () => {
    stubPage({ 'mesher-worker-code': 'legacy()' })
    const { inlinedWorkerUrl, isWorkerInlined } = await loadThread()
    inlinedWorkerUrl('mesherWasm.js')
    expect(await created[0]!.text()).toBe('legacy()')
    inlinedWorkerUrl('webgpuWorker.js')
    expect(await created[1]!.text()).toBe('throw new Error("webgpuWorker.js is not inlined in this single file build")')
    expect(isWorkerInlined('webgpuWorker.js')).toBe(false)
    expect(isWorkerInlined('mesher.js')).toBe(true)
  })
})
