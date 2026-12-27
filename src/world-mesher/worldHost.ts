import type { CustomBlockModels } from '../mesher-shared/shared'
import type { WasmWorld } from '../wasm-mesher/runtime-build/wasm_mesher'
import type { WasmModule } from './loadWasm'
import type { MeshJob, MeshToWorld, PageToWorld, SectionId, WorldOptions, WorldStats, WorldToPage } from './messages'

/** What the scheduler needs from a `MessagePort`. */
export type MeshPort = Pick<MessagePort, 'postMessage' | 'onmessage' | 'close'>

type MeshWorker = {
  port: MeshPort
  /** The setup it is ready for. */
  setup: number
  /** Sections it is working on, the first one first. */
  jobs: SectionId[]
}

/** One job is worked on, one is there already when it is done. More would only be in the way of a block that the player changes. */
const JOBS_PER_WORKER = 2
const STATS_INTERVAL = 500

const columnsAround = (sx: number, sz: number) =>
  Array.from({ length: 9 }, (_, index) => `${(sx + (index % 3) - 1) * 16},${(sz + Math.floor(index / 3) - 1) * 16}`)

/**
 * The world worker without the worker: owns the `WasmWorld`, does its light work in small pieces and gives its mesh jobs to the mesh
 * workers. The decisions what comes first are in Rust (world.rs), this only carries them out.
 */
export class WorldHost {
  private world?: WasmWorld
  private options?: WorldOptions
  private readonly workers = new Map<number, MeshWorker>()
  private setup = -1
  private camera?: Extract<PageToWorld, { type: 'camera' }>
  /** By chunk in blocks, "x,z". */
  private readonly customModels = new Map<string, CustomBlockModels>()
  private readonly heightmapsDue = new Set<string>()
  private readonly watched = { light: new Map<SectionId, number>(), blocks: new Map<SectionId, number>() }
  private statsSentAt = Number.NEGATIVE_INFINITY
  private lastStats = ''

  constructor(
    private readonly wasm: Pick<WasmModule, 'WasmWorld'>,
    private readonly toPage: (message: WorldToPage, transfer?: ArrayBuffer[]) => void,
    private readonly now: () => number = () => performance.now()
  ) {}

  handle(message: PageToWorld) {
    switch (message.type) {
      case 'world':
        this.startWorld(message.options)
        break
      case 'column': {
        const { cx, cz, words, customModels } = message
        if (customModels) this.customModels.set(`${cx * 16},${cz * 16}`, customModels)
        this.needWorld().loadColumn(cx, cz, words, this.now())
        this.heightmapsDue.add(`${cx},${cz}`)
        break
      }
      case 'unload':
        this.customModels.delete(`${message.cx * 16},${message.cz * 16}`)
        this.heightmapsDue.delete(`${message.cx},${message.cz}`)
        this.world?.unloadColumn(message.cx, message.cz)
        break
      case 'blocks': {
        const world = this.needWorld()
        const { blocks } = message
        for (let index = 0; index + 3 < blocks.length; index += 4) {
          const [x, y, z, state] = blocks.subarray(index, index + 4) as unknown as [number, number, number, number]
          if (world.setBlock(x, y, z, state, true) >= 0) this.heightmapsDue.add(`${x >> 4},${z >> 4}`)
        }
        break
      }
      case 'customModels': {
        const { cx, cz, sy, models } = message
        this.customModels.set(`${cx * 16},${cz * 16}`, models)
        this.world?.meshAgain(cx, sy, cz)
        break
      }
      case 'camera':
        this.camera = message
        this.world?.setCamera(message.x, message.y, message.z, message.distance)
        break
      case 'watch':
        for (const kind of ['light', 'blocks'] as const) {
          const before = new Map(this.watched[kind])
          this.watched[kind].clear()
          for (const section of message[kind]) this.watched[kind].set(section, before.get(section) ?? 0)
        }
        break
      case 'setup':
        this.setup = message.setup
        this.world?.meshAllAgain()
        break
      case 'meshWorker':
        this.addMeshWorker(message.index, message.port)
        break
      case 'meshWorkerGone':
        this.dropMeshWorker(message.index)
        break
    }
  }

  /**
   * Works for about `budget` ms: light, and jobs for the mesh workers that have room. Returns after how many ms it wants to be called
   * again, `undefined`: not before the next message.
   */
  run(budget: number): number | undefined {
    const { world } = this
    if (!world) return undefined
    const end = this.now() + budget
    let wait = 0
    while (wait === 0) {
      this.giveJobs()
      wait = world.work(this.now())
      if (this.now() >= end) break
    }
    // the last piece of light may have been the one a section was waiting for
    this.giveJobs()
    this.sendNews()
    return wait < 0 ? undefined : wait
  }

  private needWorld(): WasmWorld {
    if (!this.world) throw new Error('there is no world yet')
    return this.world
  }

  private startWorld(options: WorldOptions) {
    this.world?.free()
    this.options = options
    this.customModels.clear()
    this.heightmapsDue.clear()
    this.watched.light.clear()
    this.watched.blocks.clear()
    const { minY, height, lowestSection, light, invisibleStates } = options
    const none = new Uint8Array()
    const { emission = none, opacity = none, faces = new Uint32Array() } = light.tables ?? {}
    this.world = new this.wasm.WasmWorld(
      minY,
      height,
      light.hasSkyLight,
      light.useServerLight,
      light.lightHasOwnPackets,
      emission,
      opacity,
      faces,
      invisibleStates
    )
    this.world.setLowestSection(lowestSection)
    if (this.camera) this.world.setCamera(this.camera.x, this.camera.y, this.camera.z, this.camera.distance)
  }

  // ── mesh workers ──

  private addMeshWorker(index: number, port: MeshPort) {
    this.dropMeshWorker(index)
    const worker: MeshWorker = { port, setup: -1, jobs: [] }
    this.workers.set(index, worker)
    port.onmessage = ({ data }: MessageEvent<MeshToWorld>) => {
      if (data.type === 'ready') worker.setup = data.setup
      else worker.jobs.splice(worker.jobs.indexOf(`${data.sx},${data.sy},${data.sz}`), 1)
      this.onWorkerFree()
    }
  }

  /** The worker is started again by whoever drives `run`. */
  onWorkerFree: () => void = () => {}

  private dropMeshWorker(index: number) {
    const worker = this.workers.get(index)
    if (!worker) return
    this.workers.delete(index)
    worker.port.close()
    for (const section of worker.jobs) {
      const [sx, sy, sz] = section.split(',').map(Number) as [number, number, number]
      this.world?.meshAgain(sx, sy, sz)
    }
  }

  private giveJobs() {
    const world = this.world!
    for (;;) {
      let next: MeshWorker | undefined
      for (const worker of this.workers.values()) {
        if (worker.setup !== this.setup || worker.jobs.length >= JOBS_PER_WORKER) continue
        if (!next || worker.jobs.length < next.jobs.length) next = worker
      }
      if (!next) return
      const snapshot = world.nextJob(this.now())
      if (!snapshot) return
      const { sx, sy, sz, revision, states, light, biomes, missingColumns, group, groupSize } = snapshot
      snapshot.free()
      const job: MeshJob = {
        type: 'job',
        world: this.options!.id,
        setup: this.setup,
        group,
        groupSize,
        snapshot: { sx, sy, sz, revision, states, light, biomes, missingColumns }
      }
      if (this.customModels.size > 0) {
        const models = columnsAround(sx, sz).flatMap(key =>
          this.customModels.has(key) ? [[key, this.customModels.get(key)!] as [string, CustomBlockModels]] : []
        )
        if (models.length > 0) job.customModels = models
      }
      next.jobs.push(`${sx},${sy},${sz}`)
      next.port.postMessage(job, [states.buffer as ArrayBuffer, light.buffer as ArrayBuffer, biomes.buffer as ArrayBuffer])
    }
  }

  // ── news for the page ──

  private sendNews() {
    const world = this.world!
    const { id } = this.options!
    const empty = world.takeEmpty()
    if (empty.length > 0) this.toPage({ type: 'empty', world: id, sections: empty }, [empty.buffer as ArrayBuffer])
    for (const key of this.heightmapsDue) {
      const [cx, cz] = key.split(',').map(Number) as [number, number]
      const heightmap = world.heightmap(cx, cz)
      if (heightmap) this.toPage({ type: 'heightmap', world: id, cx, cz, heightmap }, [heightmap.buffer as ArrayBuffer])
    }
    this.heightmapsDue.clear()
    this.sendWatched()
    if (this.now() - this.statsSentAt >= STATS_INTERVAL) this.sendStats()
  }

  private sendWatched() {
    const world = this.world!
    for (const kind of ['light', 'blocks'] as const) {
      for (const [section, sent] of this.watched[kind]) {
        const [sx, sy, sz] = section.split(',').map(Number) as [number, number, number]
        const revision = world.revision(sx, sy, sz)
        if (revision === sent || revision === 0) continue
        const data = kind === 'light' ? world.sectionLight(sx, sy, sz) : world.sectionStates(sx, sy, sz)
        if (!data) continue // the light is not there yet, it comes with a new revision
        this.watched[kind].set(section, revision)
        this.toPage({ type: 'section', world: this.options!.id, section, [kind]: data }, [data.buffer as ArrayBuffer])
      }
    }
  }

  private sendStats() {
    this.statsSentAt = this.now()
    const stats = this.stats()
    const text = JSON.stringify(stats)
    if (text === this.lastStats) return
    this.lastStats = text
    this.toPage({ type: 'stats', world: this.options!.id, stats })
  }

  stats(): WorldStats {
    const world = this.world!
    const [columns, litByServer, calculated, lightGaveUp, editsRelit, jobs, emptySections, waiting] = world.stats()
    let running = 0
    for (const worker of this.workers.values()) running += worker.jobs.length
    return {
      columns: columns!,
      litByServer: litByServer!,
      calculated: calculated!,
      lightGaveUp: lightGaveUp!,
      editsRelit: editsRelit!,
      jobs: jobs!,
      emptySections: emptySections!,
      waiting: waiting!,
      running,
      memoryBytes: world.memoryBytes
    }
  }
}
