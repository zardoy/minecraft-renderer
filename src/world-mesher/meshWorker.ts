import type { MeshJob, MeshToPage, MeshToWorld, PageToMesh } from './messages'
import { describeError, isPanic, loadWasm } from './loadWasm'
import { SectionMesher, transferablesOf } from './sectionMesher'

/** Mesh worker: snapshots in, geometry out. See messages.ts. */

const scope = globalThis as unknown as DedicatedWorkerGlobalScope

let mesher: SectionMesher | undefined
/** Number of the newest setup, `mesher` is missing until it is ready. */
let setupNumber = -1
let world: MessagePort | undefined

const toPage = (message: MeshToPage, transfer: Transferable[] = []) => scope.postMessage(message, transfer)
const toWorld = (message: MeshToWorld) => world?.postMessage(message)

const doJob = ({ snapshot, customModels, world: worldId, group, groupSize }: MeshJob) => {
  const { sx, sy, sz, revision } = snapshot
  const result = { type: 'geometry', world: worldId, sx, sy, sz, revision, group, groupSize } as const
  const start = performance.now()
  try {
    if (!mesher) throw new Error('there is no setup yet')
    const geometry = mesher.mesh(snapshot, customModels)
    toPage({ ...result, geometry, modelInfo: mesher.takeModelInfo(), ms: performance.now() - start }, transferablesOf(geometry))
  } catch (error) {
    console.error(`[mesher] section ${sx},${sy},${sz} could not be meshed:`, error)
    // the page still has to know: other sections of the group wait for this one
    toPage({ ...result, ms: performance.now() - start })
    if (isPanic(error)) {
      toWorld({ type: 'done', sx, sy, sz })
      toPage({ type: 'broken', message: describeError(error) })
      return
    }
  }
  toWorld({ type: 'done', sx, sy, sz })
}

const useSetup = async (message: Extract<PageToMesh, { type: 'setup' }>) => {
  const { setup, mcData } = message
  setupNumber = setup
  mesher = undefined
  Object.assign(globalThis, { mcData, loadedData: mcData })
  const wasm = await loadWasm()
  if (setup !== setupNumber) return // a newer one came while the module was loading
  mesher = new SectionMesher(wasm, message)
  toWorld({ type: 'ready', setup })
}

const handleMessage = async (message: PageToMesh | { type: 'mc-web-ping'; t?: number }) => {
  switch (message.type) {
    case 'world':
      world?.close()
      world = message.port
      world.onmessage = ({ data }: MessageEvent<MeshJob>) => doJob(data)
      if (mesher) toWorld({ type: 'ready', setup: setupNumber })
      break
    case 'setup':
      await useSetup(message)
      break
    case 'mc-web-ping':
      // `preloadMesherWorkerScript` checks that the script can run
      scope.postMessage({ type: 'mc-web-pong', workerIndex: 0, t: message.t, recvAt: performance.now() })
      break
  }
}

scope.onmessage = ({ data }: MessageEvent) => {
  handleMessage(data).catch(error => toPage({ type: 'broken', message: describeError(error) }))
}
