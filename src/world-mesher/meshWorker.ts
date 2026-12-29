import { LandColors } from './landColors'
import { describeError, isPanic, loadWasm } from './loadWasm'
import { answerPing, type LandJob, type MeshJob, type MeshToPage, type MeshToWorld, type PageToMesh } from './messages'
import { SectionMesher, transferablesOf } from './sectionMesher'

/** Mesh worker: snapshots in, geometry out. The same for land beyond the render distance: blocks in, colours out. See messages.ts. */

const scope = globalThis as unknown as DedicatedWorkerGlobalScope

let mesher: SectionMesher | undefined
/** Missing when no land is drawn. */
let land: LandColors | undefined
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

const paintLand = (job: LandJob) => {
  try {
    if (land) {
      const cells = land.paint(job)
      toPage({ type: 'land', world: job.world, setup: job.setup, chunks: job.chunks, cells }, [job.chunks.buffer, cells.buffer] as ArrayBuffer[])
    }
  } catch (error) {
    console.error('[mesher] the land of some chunks has no colours:', error)
  }
  toWorld({ type: 'landDone' })
}

const useSetup = async (message: Extract<PageToMesh, { type: 'setup' }>) => {
  const { setup, mcData } = message
  setupNumber = setup
  mesher = land = undefined
  Object.assign(globalThis, { mcData, loadedData: mcData })
  const wasm = await loadWasm()
  if (setup !== setupNumber) return // a newer one came while the module was loading
  mesher = new SectionMesher(wasm, message)
  land = message.tileColors && new LandColors(message, mesher.models, message.tileColors)
  toWorld({ type: 'ready', setup })
}

const handleMessage = async (message: PageToMesh) => {
  switch (message.type) {
    case 'world':
      world?.close()
      world = message.port
      world.onmessage = ({ data }: MessageEvent<MeshJob | LandJob>) => (data.type === 'job' ? doJob(data) : paintLand(data))
      if (mesher) toWorld({ type: 'ready', setup: setupNumber })
      break
    case 'setup':
      await useSetup(message)
      break
  }
}

scope.onmessage = ({ data }: MessageEvent) => {
  if (answerPing(scope, data)) return
  handleMessage(data).catch(error => toPage({ type: 'broken', message: describeError(error) }))
}
