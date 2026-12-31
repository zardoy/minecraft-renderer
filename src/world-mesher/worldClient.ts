import type { BlockStateModelInfo, CustomBlockModels } from '../mesher-shared/shared'
import {
  MESH_WORKER_SCRIPT,
  WORLD_WORKER_SCRIPT,
  type MeshSetup,
  landBuffers,
  type LandChunks,
  type MeshToPage,
  type PageToMesh,
  type PageToWorld,
  type WorldOptions,
  type WorldStats,
  type WorldToPage
} from './messages'
import { SectionResults, type SectionResult } from './sectionResults'
import { WatchedSections } from './watchedSections'

export type WorldClientWorker = Pick<Worker, 'postMessage' | 'terminate' | 'onmessage' | 'onerror'>

export type WorldClientHost = {
  createWorker: (script: string) => WorldClientWorker
  isLoaded: (sx: number, sz: number) => boolean
  /** These sections have to be on the screen together. */
  show: (results: SectionResult[]) => void
  onHeightmap: (cx: number, cz: number, heightmap: Int16Array) => void
  onModelInfo: (info: Record<string, BlockStateModelInfo>) => void
  onStats?: (stats: WorldStats) => void
  /** What a chunk looks like from far away, in the format of `farLandCells.ts`. The array is only valid during the call. */
  onLand?: (cx: number, cz: number, cells: Uint32Array) => void
  /** Land that was asked for but never seen (cx, cz, cx, ...). It comes when the chunk is loaded, or with `addFarColumn` or `addGeneratedLand`. */
  onUnknownLand?: (chunks: Int32Array) => void
  /** All land has to be asked for again: it has other colours now, or a new world started and requests from before it get no answer. */
  onLandOutdated?: () => void
  /** The world worker had to be replaced and knows nothing: all chunks have to come again. */
  reloadChunks: () => void
}

/** Time per frame for taking new geometry in. What does not fit waits for the next frame. */
const SHOW_BUDGET_MS = 6

/** Workers that break again and again are not started forever. */
const MAX_RESTARTS = 5
const RESTARTS_WITHIN_MS = 60_000

const nextFrame = (callback: () => void) => {
  // in the background there are no frames
  const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
  if (isVisible && typeof requestAnimationFrame === 'function') requestAnimationFrame(callback)
  else setTimeout(callback, 0)
}

/** The renderer's side of the world: starts the workers, tells them what happens and shows what they send. See messages.ts. */
export class WorldClient {
  readonly watched = new WatchedSections(message => this.toWorld(message))
  stats?: WorldStats
  /** Of the running world, for F3. */
  options?: WorldOptions
  /** Average time of a mesh job. */
  readonly jobTime = { count: 0, average: 0, max: 0 }
  /** Set when the workers broke too often. */
  failure?: string

  private world?: WorldClientWorker
  private readonly meshers: WorldClientWorker[] = []
  private worldId = 0
  private setup?: MeshSetup
  private camera?: Extract<PageToWorld, { type: 'camera' }>
  private isLandOn = false
  private readonly results: SectionResults
  private queue: SectionResult[] = []
  private spentInFrame = 0
  private isFramePlanned = false
  private blocks: number[] = []
  private blocksTimer?: ReturnType<typeof setTimeout>
  private restarts: number[] = []

  constructor(private readonly host: WorldClientHost) {
    this.results = new SectionResults(host)
  }

  get workerCount() {
    return this.meshers.length
  }

  /** Results that wait for the next frame. */
  get queued() {
    return this.queue.length
  }

  // ── what the renderer tells ──

  setWorkerCount(count: number) {
    if (this.failure) return
    if (!this.world) this.startWorldWorker()
    while (this.meshers.length > Math.max(1, count)) {
      this.meshers.pop()!.terminate()
      this.toWorld({ type: 'meshWorkerGone', index: this.meshers.length })
    }
    while (this.meshers.length < Math.max(1, count)) this.startMesher(this.meshers.length)
  }

  /** New block models or mesher settings: everything is meshed again with them. */
  setSetup(setup: Omit<MeshSetup, 'type' | 'setup'>) {
    this.setup = { ...setup, type: 'setup', setup: (this.setup?.setup ?? 0) + 1 }
    for (const mesher of this.meshers) this.toMesher(mesher, this.setup)
    this.toWorld({ type: 'setup', setup: this.setup.setup })
    this.host.onLandOutdated?.()
  }

  /** Everything is meshed again as it is, to check that the screen shows what the world is. */
  meshAllAgain() {
    if (this.setup) this.toWorld({ type: 'setup', setup: this.setup.setup })
  }

  /** Forgets everything, the chunks have to come again. */
  startWorld(options: Omit<WorldOptions, 'id'>) {
    this.options = { ...options, id: ++this.worldId }
    this.results.clear()
    this.watched.clear()
    this.queue = []
    this.blocks = []
    this.toWorld({ type: 'world', options: this.options })
    this.host.onLandOutdated?.()
  }

  loadColumn(cx: number, cz: number, words: Uint32Array, customModels?: CustomBlockModels) {
    this.sendBlocks()
    this.toWorld({ type: 'column', cx, cz, words, customModels }, [words.buffer as ArrayBuffer])
  }

  unloadColumn(cx: number, cz: number) {
    this.sendBlocks()
    this.toWorld({ type: 'unload', cx, cz })
    this.watched.forgetColumn(cx, cz)
    if (this.options) this.results.forgetColumn(cx, cz, this.options.minY >> 4, ((this.options.minY + this.options.height) >> 4) - 1)
  }

  setBlock(x: number, y: number, z: number, state: number) {
    this.blocks.push(x, y, z, state)
    // changes that come together (an explosion, a door) are shown together
    this.blocksTimer ??= setTimeout(() => this.sendBlocks(), 0)
  }

  setCustomModels(cx: number, cz: number, sy: number, models: CustomBlockModels) {
    this.sendBlocks()
    this.toWorld({ type: 'customModels', cx, cz, sy, models })
  }

  setCamera(x: number, y: number, z: number, distance: number) {
    this.camera = { type: 'camera', x, y, z, distance }
    this.toWorld(this.camera)
  }

  /** On: `onLand` gets what every chunk looks like from far away, those that were unloaded since included when they are asked for. */
  setLand(on: boolean) {
    if (on === this.isLandOn) return
    this.isLandOn = on
    this.toWorld({ type: 'land', on })
  }

  /** cx, cz, cx, ... What is not known comes as soon as it is. */
  requestLand(chunks: Int32Array) {
    this.toWorld({ type: 'landWanted', chunks })
  }

  /** A chunk that is not going to be loaded, only for the land. */
  addFarColumn(cx: number, cz: number, words: Uint32Array) {
    this.toWorld({ type: 'farColumn', cx, cz, words }, [words.buffer as ArrayBuffer])
  }

  /** What the chunks of `onUnknownLand` will look like. What was loaded in the meantime stays as it is. */
  addGeneratedLand(land: LandChunks) {
    if (this.options) this.toWorld({ type: 'generatedLand', world: this.options.id, land }, landBuffers(land))
  }

  destroy() {
    this.world?.terminate()
    this.world = undefined
    for (const mesher of this.meshers.splice(0)) mesher.terminate()
    clearTimeout(this.blocksTimer)
    this.results.clear()
    this.queue = []
  }

  private sendBlocks() {
    clearTimeout(this.blocksTimer)
    this.blocksTimer = undefined
    if (this.blocks.length === 0) return
    const blocks = Int32Array.from(this.blocks)
    this.blocks = []
    this.toWorld({ type: 'blocks', blocks }, [blocks.buffer])
  }

  // ── workers ──

  private toWorld(message: PageToWorld, transfer: Transferable[] = []) {
    this.world?.postMessage(message, transfer)
  }

  private toMesher(mesher: WorldClientWorker, message: PageToMesh, transfer: Transferable[] = []) {
    mesher.postMessage(message, transfer)
  }

  private startWorldWorker() {
    const world = this.host.createWorker(WORLD_WORKER_SCRIPT)
    this.world = world
    world.onmessage = ({ data }: MessageEvent<WorldToPage>) => {
      if (this.world === world) this.fromWorld(data)
    }
    world.onerror = event => {
      if (this.world === world) this.replaceWorldWorker(event.message || 'the script could not be loaded')
    }
    if (this.isLandOn) this.toWorld({ type: 'land', on: true })
  }

  private startMesher(index: number) {
    const mesher = this.host.createWorker(MESH_WORKER_SCRIPT)
    this.meshers[index] = mesher
    mesher.onmessage = ({ data }: MessageEvent<MeshToPage>) => {
      if (this.meshers[index] === mesher) this.fromMesher(index, data)
    }
    mesher.onerror = event => {
      if (this.meshers[index] === mesher) this.replaceMesher(index, event.message || 'the script could not be loaded')
    }
    if (this.setup) this.toMesher(mesher, this.setup)
    this.connect(index)
  }

  private connect(index: number) {
    const { port1, port2 } = new MessageChannel()
    this.toMesher(this.meshers[index]!, { type: 'world', port: port1 }, [port1])
    this.toWorld({ type: 'meshWorker', index, port: port2 }, [port2])
  }

  private replaceMesher(index: number, reason: string) {
    console.error(`[renderer] mesh worker ${index} broke:`, reason)
    this.meshers[index]!.terminate()
    if (this.mayRestart(reason)) this.startMesher(index)
    // the others do its jobs
    else this.toWorld({ type: 'meshWorkerGone', index })
  }

  private replaceWorldWorker(reason: string) {
    console.error('[renderer] the world worker broke, all chunks are loaded again:', reason)
    this.world?.terminate()
    this.world = undefined
    if (!this.mayRestart(reason)) return
    this.startWorldWorker()
    if (this.setup) this.toWorld({ type: 'setup', setup: this.setup.setup })
    if (this.camera) this.toWorld(this.camera)
    for (const index of this.meshers.keys()) this.connect(index)
    if (!this.options) return
    this.startWorld(this.options)
    this.host.reloadChunks()
  }

  private mayRestart(reason: string) {
    const now = Date.now()
    this.restarts = this.restarts.filter(time => now - time < RESTARTS_WITHIN_MS)
    if (this.restarts.length >= MAX_RESTARTS) {
      this.failure = reason
      console.error(`[renderer] ${MAX_RESTARTS} workers broke within a minute, no more are started. New chunks do not appear any more.`)
      return false
    }
    this.restarts.push(now)
    return true
  }

  // ── results ──

  private fromWorld(message: WorldToPage) {
    if (message.type === 'broken') {
      this.replaceWorldWorker(message.message)
      return
    }
    if (message.type === 'problem') {
      console.error('[renderer] world worker:', message.message)
      return
    }
    if (message.world !== this.worldId) return
    switch (message.type) {
      case 'empty': {
        const { sections } = message
        for (let index = 0; index + 5 < sections.length; index += 6) {
          const [sx, sy, sz, revision, group, groupSize] = sections.subarray(index, index + 6) as unknown as [number, number, number, number, number, number]
          this.add({ sx, sy, sz, revision, group, groupSize })
        }
        break
      }
      case 'heightmap':
        if (this.host.isLoaded(message.cx, message.cz)) this.host.onHeightmap(message.cx, message.cz, message.heightmap)
        break
      case 'section':
        this.watched.received(message.section, message.light, message.blocks)
        break
      case 'landUnknown':
        this.host.onUnknownLand?.(message.chunks)
        break
      case 'stats':
        this.stats = message.stats
        this.host.onStats?.(message.stats)
        break
    }
  }

  private fromMesher(index: number, message: MeshToPage) {
    if (message.type === 'broken') {
      this.replaceMesher(index, message.message)
      return
    }
    if (message.world !== this.worldId) return
    if (message.type === 'land') {
      if (message.setup !== this.setup?.setup) return
      const { chunks, cells } = message
      const words = (cells.length / chunks.length) * 2
      for (let index = 0; index * 2 < chunks.length; index++) {
        this.host.onLand?.(chunks[index * 2]!, chunks[index * 2 + 1]!, cells.subarray(index * words, (index + 1) * words))
      }
      return
    }
    const { sx, sy, sz, revision, group, groupSize, geometry, modelInfo, ms } = message
    this.jobTime.average += (ms - this.jobTime.average) / Math.min(++this.jobTime.count, 500)
    this.jobTime.max = Math.max(this.jobTime.max, ms)
    if (modelInfo) this.host.onModelInfo(modelInfo)
    this.add({ sx, sy, sz, revision, group, groupSize, geometry: geometry ?? 'failed' })
  }

  /** What the player changed goes in at once, chunks as fast as the frames allow. */
  private add(result: SectionResult) {
    if (result.group !== 0) {
      this.results.add(result)
      return
    }
    this.queue.push(result)
    this.showQueued()
  }

  private showQueued() {
    if (this.queue.length === 0) return
    const start = performance.now()
    let shown = 0
    while (shown < this.queue.length && this.spentInFrame + performance.now() - start < SHOW_BUDGET_MS) this.results.add(this.queue[shown++]!)
    this.queue.splice(0, shown)
    this.spentInFrame += performance.now() - start
    if (this.isFramePlanned) return
    this.isFramePlanned = true
    nextFrame(() => {
      this.isFramePlanned = false
      this.spentInFrame = 0
      this.showQueued()
    })
  }
}
