/* eslint-disable guard-for-in */
import { EventEmitter } from 'events'
import { Vec3 } from 'vec3'
import TypedEmitter from 'typed-emitter'
import { WorldBlockProvider } from 'mc-assets/dist/worldBlockProvider'
import { subscribeKey } from 'valtio/utils'
import { proxy, subscribe } from 'valtio'
import type { ResourcesManagerTransferred } from '../resourcesManager/resourcesManager'
import { dynamicMcDataFiles } from './buildSharedConfig.mjs'
import { getMesherVersionTables } from './mesherMcDataSupply'
import { MesherResultQueue } from './mesherResultQueue'
import { DisplayWorldOptions, GraphicsInitOptions, RendererReactiveState, SoundSystem, UpdateCameraOptions } from '../graphicsBackend/types'
import {
  HighestBlockInfo,
  CustomBlockModels,
  BlockStateModelInfo,
  getBlockAssetsCacheKey,
  MesherConfig,
  MesherMainEvent,
  SECTION_HEIGHT
} from '../mesher-shared/shared'
import { classifyRemesh, classifyUnchangedRemesh, noteDirtyReason, sectionTrace, setSectionTraceEnabled, traceSection } from './sectionTrace'
import { RangeSkippedSections } from './rangeSkippedSections'
import { chunkPos } from './simpleUtils'
import { addNewStat, MC_RENDERER_DEBUG_OVERLAY_CLASS, removeAllStats, updatePanesVisibility, updateStatText } from './ui/newStats'
import { getPlayerStateUtils } from '../graphicsBackend/playerState'
// TODO: Fix PlayerStateRenderer and PlayerStateUtils imports
type PlayerStateUtils = ReturnType<typeof getPlayerStateUtils>
import { MesherLogReader } from './mesherlogReader'
import { setSkinsConfig } from './utils/skins'
import { calculateSkyLightSimple } from './skyLight'
import { WorldViewWorker } from '../worldView'
import { bindAbortableEmitterListener, bindAbortableListener } from './bindAbortableListener'
import { generateSpiralMatrix } from './spiral'
import { PlayerStateReactive } from '../playerState/playerState'
import { IndexedData } from 'minecraft-data'
import { WorldRendererConfig } from '../graphicsBackend/config'
import { CameraCollisionBlockCache } from '../three/cameraCollisionBlockCache'
import { RendererLightCache } from '../lighting/cache/rendererLightCache'
import { resolveLightingMode, type LightingDebugInfo } from '../lighting/lightingDebugInfo'
import { ClientLightCoordinator, type ClientLightHost } from '../lighting/coordinator/clientLightCoordinator'
import {
  bumpClientLightTraceSessionEpoch,
  ingestRemoteClientLightTraceMessage,
  isClientLightTraceEnabled,
  isClientLightTraceMessage,
  maybeEnableClientLightTraceFromLocation,
  recordClientLightTrace,
  setClientLightTraceConfigListener
} from '../lighting/debug/clientLightTrace'
import {
  LIGHT_OWNER_WORKER_SCRIPT,
  shouldAcceptMeshGeometry,
  shouldSpawnClientLightOwner,
  skyLightEnabledFromRendererState
} from '../lighting/owner/clientLightOwner'
import { shouldDispatchCoveringRemesh, validateMeshResultVersions } from '../lighting/versioning/clientLightVersions'
import type { FeedChunkPacketPayload } from '../worldView/types'
import { versionToNumber } from './utils'
import { parseColumn } from './columnSectionStates'
import { WASM_MESHER_URL_GLOBAL } from '../wasm-mesher/wasmBinaryUrl'

function mod(x, n) {
  return ((x % n) + n) % n
}

/** Main-thread time one task may spend adding queued columns before it yields (the rest continues in the next task). */
const ADD_COLUMNS_SLICE_MS = 6

export abstract class WorldRendererCommon<WorkerSend = any, WorkerReceive = any> {
  worldReadyResolvers = Promise.withResolvers<void>()
  worldReadyPromise = this.worldReadyResolvers.promise
  timeOfTheDay = 0
  lastMesherSkyLight = 15
  worldSizeParams = { minY: 0, worldHeight: 256 }
  /** Block columns for third-person voxel DDA (renderer thread). */
  cameraCollisionBlockCache: CameraCollisionBlockCache
  /** Packed block/sky light for entity sampling (renderer thread). */
  rendererLightCache: RendererLightCache
  reactiveDebugParams = proxy({
    stopRendering: false,
    chunksRenderAboveOverride: undefined as number | undefined,
    chunksRenderAboveEnabled: false,
    chunksRenderBelowOverride: undefined as number | undefined,
    chunksRenderBelowEnabled: false,
    chunksRenderDistanceOverride: undefined as number | undefined,
    chunksRenderDistanceEnabled: false,
    disableEntities: false,
    /** Tint section borders by occlusion BFS step (perf debug overlay). */
    caveCullingDebug: false
    // disableParticles: false
  })

  active = false

  // #region CHUNK & SECTIONS TRACKING
  loadedChunks = {} as Record<string, boolean> // data is added for these chunks and they might be still processing

  finishedChunks = {} as Record<string, boolean> // these chunks are fully loaded into the world (scene)

  finishedSections = {} as Record<string, boolean> // these sections are fully loaded into the world (scene)

  // loading sections (chunks)
  sectionsWaiting = new Map<string, number>()
  /** Columns handed to the light engine so far (compare with the engine's fallback relights in `getSectionsDebugState`) */
  columnsIngestedForLight = 0
  /** Why the remesh requests made right now are made (for the section trace only) */
  private dirtyReason = 'other'
  /** Remesh requests dropped for being out of the camera chunk's range, sent again when the camera chunk changes (see `RangeSkippedSections`) */
  private readonly rangeSkipped = new RangeSkippedSections()
  /** Diagnostics: last few `addColumn` calls per chunk key (time + whether it was a light update). */
  columnLoadLog = new Map<string, Array<{ time: number; light: boolean }>>()

  queuedChunks = new Set<string>()
  queuedFunctions = [] as Array<() => void>
  // #endregion

  renderUpdateEmitter = new EventEmitter() as unknown as TypedEmitter<{
    dirty(pos: Vec3, value: boolean): void
    update(/* pos: Vec3, value: boolean */): void
    chunkFinished(key: string): void
    heightmap(key: string, heightmap: Int16Array): void
  }>
  customTexturesDataUrl = undefined as string | undefined
  workers: any[] = []
  /** Client light owner session and the version bookkeeping that keeps owner-lit meshes consistent. */
  readonly lightCoordinator = new ClientLightCoordinator(this.createLightHost())
  viewerChunkPosition?: Vec3
  // Last viewer chunk-grid coords for which `onViewerChunkPositionChanged`
  // fired — throttles the hook to chunk-grid changes.
  private lastViewerChunkGridX?: number
  private lastViewerChunkGridZ?: number
  lastCamUpdate = 0
  droppedFpsPercentage = 0
  initialChunkLoadWasStartedIn: number | undefined
  initialChunksLoad = true
  enableChunksLoadDelay = false
  texturesVersion?: string
  viewDistance = -1
  onRenderDistanceChanged?: (viewDistance: number) => void
  chunksLength = 0
  allChunksFinished = false
  messageQueue = new MesherResultQueue()
  isProcessingQueue = false
  ONMESSAGE_TIME_LIMIT = 30 // ms

  handleResize = () => {}
  highestBlocksByChunks = new Map<string, { [chunkKey: string]: HighestBlockInfo }>()
  blockEntities = {}

  workersProcessAverageTime = 0
  workersProcessAverageTimeCount = 0
  maxWorkersProcessTime = 0
  workersPreAverageTime = 0
  workersWasmAverageTime = 0
  workersPostAverageTime = 0
  workersPhaseSampleCount = 0
  // Pre-stage substage averages (column-mode perf instrumentation).
  workersPreTargetConvertAverageTime = 0
  workersPreNeighborConvertAverageTime = 0
  workersPreNeighborCountAverage = 0
  workersPreTypedArrayBuildAverageTime = 0
  workersPreOtherAverageTime = 0
  // Cumulative cache hit/miss counters (column-mode conversion cache).
  workersPreCacheHitsTotal = 0
  workersPreCacheMissesTotal = 0
  workersPreWasmParseHitsTotal = 0
  workersPreWasmParseMissesTotal = 0
  private static readonly PHASE_PERF_LOG_INTERVAL = 64
  geometryReceiveCount = {} as Record<number, number>
  allLoadedIn: undefined | number
  onWorldSwitched = [] as Array<() => void>
  renderTimeMax = 0
  renderTimeAvg = 0
  renderTimeAvgCount = 0
  edgeChunks = {} as Record<string, boolean>
  lastAddChunk = null as null | {
    timeout: any
    x: number
    z: number
  }
  neighborChunkUpdates = true
  lastChunkDistance = 0
  debugStopGeometryUpdate = false

  protocolCustomBlocks = new Map<string, CustomBlockModels>()
  private mesherPoolSnapshot = {
    mesherWorkers: -1,
    wasmMesher: false,
    dedicatedChangeWorker: false
  }
  private mesherReconfigureQueue: Promise<void> = Promise.resolve()
  private heightmapDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()

  // Geometry throttle: first dirty per section is instant, subsequent within window are grouped
  private sectionDirtyCount = new Map<string, number>()
  /**
   * End of each section's throttle window (Date.now() ms). Every window is GEOMETRY_THROTTLE_DELAY long, so insertion order is deadline
   * order and one timer serves them all: a timer per section cost a large part of each column load (5 sections dirty per section loaded).
   */
  private sectionDirtyDeadlines = new Map<string, number>()
  private sectionDirtyFlushTimer: ReturnType<typeof setTimeout> | undefined
  private sectionDirtyPendingArgs = new Map<string, { pos: Vec3; value: boolean; useChangeWorker: boolean; urgent?: boolean }>()
  private sectionDirtyLightMeta = new Map<string, { lightPublicationVersion: number; worldGeneration?: number }>()
  /**
   * Sections made dirty by a block change since their last mesh. A section that gets its first mesh this way (e.g. the solid stone behind
   * a broken block) shows at once: fading it in like newly loaded terrain showed the sky through the hole for the fade time.
   */
  readonly blockChangedSections = new Set<string>()
  /**
   * Id of the mesher geometry each section shows. Sent with every remesh request, so the mesher can answer `unchanged` instead of the same
   * mesh again (`mesherUnchangedReplies`).
   */
  readonly installedGeometryIds = new Map<string, number>()
  /** sections whose next mesh must come in full (an `unchanged` reply did not match what is shown) */
  private readonly forceGeometrySections = new Set<string>()
  /**
   * State last applied per block position, for recent changes only (bounded). The server confirming a block the client already placed or
   * broke sets the same state again a few ms later; re-meshing for it doubled the work of every placement. Cleared for a column when its
   * data is replaced or unloaded.
   */
  private readonly recentBlockStates = new Map<string, number>()
  private static readonly GEOMETRY_THROTTLE_THRESHOLD = 1
  private static readonly GEOMETRY_THROTTLE_DELAY = 100 // ms

  blockStateModelInfo = new Map<string, BlockStateModelInfo>()

  abstract outputFormat: 'threeJs' | 'webgpu'
  worldBlockProvider!: WorldBlockProvider
  soundSystem: SoundSystem | undefined

  abstract changeBackgroundColor(color: [number, number, number]): void
  abstract changeCardinalLight(cardinalLight: string): void

  /** Override in subclass to check if any enabled module requires heightmap data */
  protected anyModuleRequiresHeightmap(): boolean {
    return false
  }

  /**
   * Effective instanced cube-shader path (config + runtime caps).
   * WorldRendererThree adds WebGL2; worker uses {@link getMesherConfig}.shaderCubeBlocks.
   */
  protected isShaderCubeBlocksEnabled(): boolean {
    return this.worldRendererConfig.shaderCubeBlocks === true
  }

  /** Leaves and grass blocks on the shader cube path; WebGPU only so far. */
  protected isShaderCubeCutoutEnabled(): boolean {
    return false
  }

  shaderCubeBlocksEnabled(): boolean {
    return this.isShaderCubeBlocksEnabled()
  }

  worldRendererConfig: WorldRendererConfig
  playerStateReactive: PlayerStateReactive
  playerStateUtils: PlayerStateUtils
  reactiveState: RendererReactiveState
  mesherLogReader: MesherLogReader | undefined
  forceCallFromMesherReplayer = false
  stopMesherMessagesProcessing = false

  abortController = new AbortController()
  protected valtioUnsubs: Array<() => void> = []
  lastRendered = 0
  renderingActive = true
  geometryReceiveCountPerSec = 0
  mesherLogger = {
    contents: [] as string[],
    active: new URL(location.href).searchParams.get('mesherlog') === 'true'
  }
  currentRenderedFrames = 0
  fpsAverage = 0
  lastFps = 0
  fpsWorst = undefined as number | undefined
  fpsSamples = 0
  backendInfoReport = '-'
  chunksFullInfo = '-'
  workerCustomHandleTime = 0
  /** geometry array bytes received from the mesher, and not sent because the mesh was unchanged (debug stat) */
  readonly geometryBytes = { received: 0, skipped: 0 }

  get version() {
    return this.displayOptions.version
  }

  get displayAdvancedStats() {
    return (this.initOptions.config.statsVisible ?? 0) > 1
  }

  constructor(
    public readonly resourcesManager: ResourcesManagerTransferred,
    public displayOptions: DisplayWorldOptions,
    public initOptions: GraphicsInitOptions
  ) {
    this.cameraCollisionBlockCache = new CameraCollisionBlockCache(this.displayOptions.version)
    this.rendererLightCache = new RendererLightCache(this.displayOptions.version)
    this.snapshotInitialValues()
    this.worldRendererConfig = displayOptions.inWorldRenderingConfig
    this.playerStateReactive = displayOptions.playerStateReactive!
    this.playerStateUtils = getPlayerStateUtils(this.playerStateReactive)
    this.reactiveState = displayOptions.rendererState!
    if (this.worldRendererConfig.debugSectionTrace) setSectionTraceEnabled(true)
    maybeEnableClientLightTraceFromLocation()
    if (isClientLightTraceEnabled()) bumpClientLightTraceSessionEpoch()
    setClientLightTraceConfigListener(() => {
      this.lightCoordinator.syncTraceConfig()
    })
    // this.mesherLogReader = new MesherLogReader(this)
    this.renderUpdateEmitter.on('update', () => {
      const loadedChunks = Object.keys(this.finishedChunks).length
      updateStatText('loaded-chunks', `${loadedChunks}/${this.chunksLength} chunks (${this.lastChunkDistance}/${this.viewDistance})`)
    })

    addNewStat('downloaded-chunks', 100, 140, 20, { className: MC_RENDERER_DEBUG_OVERLAY_CLASS })

    this.connect(this.displayOptions.worldView as any)

    const chunksUpdateInterval = setInterval(() => {
      this.geometryReceiveCountPerSec = Object.values(this.geometryReceiveCount).reduce((acc, curr) => acc + curr, 0)
      this.geometryReceiveCount = {}
      updatePanesVisibility(this.displayAdvancedStats)
      this.updateChunksStats()
    }, 500)
    const fpsUpdateInterval = setInterval(() => {
      this.fpsUpdate()
    }, 1000)
    this.abortController.signal.addEventListener('abort', () => {
      clearInterval(chunksUpdateInterval)
      clearInterval(fpsUpdateInterval)
    })
  }

  fpsUpdate() {
    this.fpsSamples++
    this.fpsAverage = (this.fpsAverage * (this.fpsSamples - 1) + this.currentRenderedFrames) / this.fpsSamples
    if (this.fpsWorst === undefined) {
      this.fpsWorst = this.currentRenderedFrames
    } else {
      this.fpsWorst = Math.min(this.fpsWorst, this.currentRenderedFrames)
    }
    this.lastFps = this.currentRenderedFrames
    this.displayOptions.nonReactiveState.fps = this.currentRenderedFrames
    this.displayOptions.nonReactiveState.worstRenderTime = this.renderTimeMax
    this.displayOptions.nonReactiveState.avgRenderTime = this.renderTimeAvg
    this.currentRenderedFrames = 0
  }

  logWorkerWork(message: string | (() => string)) {
    if (!this.mesherLogger.active) return
    this.mesherLogger.contents.push(typeof message === 'function' ? message() : message)
  }

  async init() {
    if (this.active) throw new Error('WorldRendererCommon is already initialized')

    await Promise.all([
      this.resetWorkers(),
      (async () => {
        if (this.resourcesManager.currentResources?.allReady) {
          await this.updateAssetsData()
        }
      })()
    ])

    const onAssetsTexturesUpdated = async () => {
      if (!this.active) return
      await this.updateAssetsData()
    }
    bindAbortableEmitterListener(this.resourcesManager, 'assetsTexturesUpdated', onAssetsTexturesUpdated, this.abortController.signal)

    this.watchReactivePlayerState()
    this.watchReactiveConfig()
    this.watchMesherPoolConfig()
    this.worldReadyResolvers.resolve()
  }

  snapshotInitialValues() {}

  wasChunkSentToWorker(chunkKey: string) {
    return this.loadedChunks[chunkKey]
  }

  async getHighestBlocks(chunkKey: string) {
    return this.highestBlocksByChunks.get(chunkKey)
  }

  updateCustomBlock(chunkKey: string, blockPos: string, model: string) {
    this.protocolCustomBlocks.set(chunkKey, {
      ...this.protocolCustomBlocks.get(chunkKey),
      [blockPos]: model
    })
    this.logWorkerWork(() => `-> updateCustomBlock ${chunkKey} ${blockPos} ${model} ${this.wasChunkSentToWorker(chunkKey)}`)
    if (this.wasChunkSentToWorker(chunkKey)) {
      const [x, y, z] = blockPos.split(',').map(Number)
      this.setBlockStateId(new Vec3(x, y, z), undefined)
    }
  }

  async getBlockInfo(blockPos: { x: number; y: number; z: number }, stateId: number) {
    const CHUNK_SIZE = 16
    const chunkKey = `${Math.floor(blockPos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(blockPos.z / CHUNK_SIZE) * CHUNK_SIZE}`
    const customBlockName = this.protocolCustomBlocks.get(chunkKey)?.[`${blockPos.x},${blockPos.y},${blockPos.z}`]
    const cacheKey = getBlockAssetsCacheKey(stateId, customBlockName)
    const modelInfo = this.blockStateModelInfo.get(cacheKey)
    return {
      customBlockName,
      modelInfo
    }
  }

  private getMesherWorkerScript(): 'wasm' | 'legacy' {
    return this.worldRendererConfig.wasmMesher ? 'wasm' : 'legacy'
  }

  private createMesherWorker() {
    const script = this.getMesherWorkerScript()
    return initMesherWorker(
      data => {
        if (Array.isArray(data)) {
          for (const message of data) this.messageQueue.push(message)
        } else {
          this.messageQueue.push(data)
        }
        void this.processMessageQueue('worker')
      },
      script === 'wasm' ? 'mesherWasm.js' : 'mesher.js'
    )
  }

  initWorkers(numWorkers = this.worldRendererConfig.mesherWorkers) {
    for (let i = 0; i < numWorkers; i++) {
      this.workers.push(this.createMesherWorker())
    }
    this.lightCoordinator.maybeSpawn()
    this.lightCoordinator.syncTraceConfig()
  }

  setClientLightProbe(points: Array<[number, number, number]>) {
    this.lightCoordinator.setProbe(points)
  }

  hasClientLightOwner(): boolean {
    return this.lightCoordinator.hasOwner()
  }

  getClientLightOwnerWorker(): Worker | null {
    return this.lightCoordinator.getWorker()
  }

  getClientLightOwnerFailureReason(): string | null {
    return this.lightCoordinator.getFailureReason()
  }

  /** Lighting mode and the light at a world position, for the F3 debug overlay (see `formatLightingLine`). */
  getLightingDebugInfo(x: number, y: number, z: number): LightingDebugInfo {
    const config = this.worldRendererConfig
    const running = this.hasClientLightOwner()
    const raw = this.rendererLightCache.getRawLight(Math.floor(x), Math.floor(y), Math.floor(z))
    return {
      mode: resolveLightingMode(config.enableLighting, running),
      block: raw?.block,
      sky: raw?.sky,
      clientEngineUnavailableReason: config.enableClientLight === true && !running ? this.getClientLightOwnerFailureReason() : null
    }
  }

  columnIncarnationFor(columnKey: string): number {
    return this.lightCoordinator.columnIncarnationFor(columnKey)
  }

  private createLightHost(): ClientLightHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const renderer = this
    return {
      get version() {
        return renderer.version
      },
      get workers() {
        return renderer.workers
      },
      get rendererLightCache() {
        return renderer.rendererLightCache
      },
      get worldRendererConfig() {
        return renderer.worldRendererConfig
      },
      get worldSizeParams() {
        return renderer.worldSizeParams
      },
      get playerStateReactive() {
        return renderer.playerStateReactive
      },
      get sectionsWaiting() {
        return renderer.sectionsWaiting
      },
      get loadedChunks() {
        return renderer.loadedChunks
      },
      get sectionDirtyLightMeta() {
        return renderer.sectionDirtyLightMeta
      },
      getSectionHeight: () => renderer.getSectionHeight(),
      getWorkerNumber: (pos, updateAction) => renderer.getWorkerNumber(pos, updateAction),
      setSectionDirty: (pos, value, useChangeWorker) => renderer.setSectionDirty(pos, value, useChangeWorker),
      dispatchDirtyImmediate: (pos, value, useChangeWorker) => renderer._dispatchDirtyImmediate(pos, value, useChangeWorker),
      createLightOwnerWorker: onMessage => initMesherWorker(onMessage, LIGHT_OWNER_WORKER_SCRIPT)
    }
  }

  feedChunkPacket(payload: FeedChunkPacketPayload) {
    const { kind, ...rest } = payload
    const message = { type: kind, ...rest }
    const isLightPacket = kind === 'setUpdateLightV17' || kind === 'setUpdateLightV16'
    const ownerSession = this.lightCoordinator.session
    if (ownerSession && isLightPacket) {
      ownerSession.pushRawUpdateLight(kind, rest as Record<string, unknown>)
      if (ownerSession.isReady) return
    }
    for (const worker of this.workers) {
      worker.postMessage(message)
    }
  }

  private syncMesherPoolSnapshot() {
    this.mesherPoolSnapshot = {
      mesherWorkers: this.worldRendererConfig.mesherWorkers,
      wasmMesher: this.worldRendererConfig.wasmMesher,
      dedicatedChangeWorker: this.worldRendererConfig.dedicatedChangeWorker
    }
  }

  private watchMesherPoolConfig() {
    this.syncMesherPoolSnapshot()

    const tryReconfigure = () => {
      const cfg = this.worldRendererConfig
      const snap = this.mesherPoolSnapshot
      if (cfg.mesherWorkers === snap.mesherWorkers && cfg.wasmMesher === snap.wasmMesher && cfg.dedicatedChangeWorker === snap.dedicatedChangeWorker) {
        return
      }
      this.syncMesherPoolSnapshot()
      this.enqueueMesherWorkersReconfigure()
    }

    for (const key of ['mesherWorkers', 'wasmMesher', 'dedicatedChangeWorker'] as const) {
      this.valtioUnsubs.push(this.onReactiveConfigUpdated(key, tryReconfigure, false))
    }
  }

  private enqueueMesherWorkersReconfigure() {
    this.mesherReconfigureQueue = this.mesherReconfigureQueue
      .then(() => this.reconfigureMesherWorkers())
      .catch(err => {
        console.error('[Mesher] Failed to reconfigure workers:', err)
      })
  }
  private clearMesherPendingState() {
    this.sectionsWaiting.clear()
    this.rangeSkipped.clear()
    this.columnLoadLog.clear()
    this.toWorkerMessagesQueue = {}
    this.queueAwaited = false
    this.messageQueue.clear()
    this.isProcessingQueue = false
    this.clearSectionDirtyWindows()
    this.sectionDirtyCount.clear()
    this.sectionDirtyPendingArgs.clear()
    this.sectionDirtyLightMeta.clear()
    this.blockChangedSections.clear()
    this.installedGeometryIds.clear()
    this.forceGeometrySections.clear()
    this.recentBlockStates.clear()
    this.lightCoordinator.clearPendingMesherState()
    this.reactiveState.world.mesherWork = false
  }

  private terminateAllMesherWorkers() {
    for (const worker of this.workers) {
      worker.terminate()
    }
    this.workers = []
  }

  private async bootstrapMesherWorkers() {
    if (this.workers.length === 0) return

    this.sendMesherMcData()
    await this.updateAssetsData()
    this.logWorkerWork('# mesher workers bootstrapped')
  }

  async reconfigureMesherWorkers() {
    if (!this.active) return

    this.clearMesherPendingState()
    // Worker topology revisions belong to the previous mesher lifetime.
    // Reloaded columns replay owner snapshots through identical ingest.
    this.lightCoordinator.forgetRequiredTopology()
    this.terminateAllMesherWorkers()
    this.initWorkers()
    await this.bootstrapMesherWorkers()
    if (!this.active) return

    await this.requestLoadedChunksReload()
  }

  private async requestLoadedChunksReload() {
    try {
      const worldView = this.displayOptions.worldView as {
        reloadLoadedChunks?: () => void | Promise<void>
      }

      if (typeof worldView.reloadLoadedChunks === 'function') {
        await worldView.reloadLoadedChunks()
        return
      }

      const workerScope = globalThis as typeof globalThis & { WorkerGlobalScope?: typeof WorkerGlobalScope }
      if (typeof workerScope.WorkerGlobalScope !== 'undefined' && globalThis instanceof workerScope.WorkerGlobalScope) {
        // eslint-disable-next-line no-restricted-globals
        self.postMessage({ type: 'reloadLoadedChunks' })
      }
    } catch (err) {
      console.error('[Mesher] Failed to reload chunks after worker reconfigure:', err)
    }
  }

  onReactivePlayerStateUpdated<T extends keyof PlayerStateReactive>(key: T, callback: (value: PlayerStateReactive[T]) => void, initial = true) {
    if (initial) {
      callback(this.playerStateReactive[key])
    }
    return subscribeKey(this.playerStateReactive, key, callback)
  }

  onReactiveConfigUpdated<T extends keyof typeof this.worldRendererConfig>(
    key: T,
    callback: (value: (typeof this.worldRendererConfig)[T]) => void,
    initial = true
  ) {
    if (initial) {
      callback(this.worldRendererConfig[key])
    }
    if ((key as any) === '*') {
      return subscribe(this.worldRendererConfig, callback as any)
    }
    return subscribeKey(this.worldRendererConfig, key, callback)
  }

  onReactiveDebugUpdated<T extends keyof typeof this.reactiveDebugParams>(key: T, callback: (value: (typeof this.reactiveDebugParams)[T]) => void) {
    callback(this.reactiveDebugParams[key])
    subscribeKey(this.reactiveDebugParams, key, callback)
  }

  watchReactivePlayerState() {
    this.valtioUnsubs.push(
      this.onReactivePlayerStateUpdated('backgroundColor', value => {
        this.changeBackgroundColor(value)
      })
    )
    this.valtioUnsubs.push(
      this.onReactivePlayerStateUpdated('cardinalLight', value => {
        this.changeCardinalLight(value)
      })
    )
    this.valtioUnsubs.push(
      this.onReactivePlayerStateUpdated(
        'lightingDisabled',
        value => {
          this.lightCoordinator.session?.setSkyLightEnabled(skyLightEnabledFromRendererState({ lightingDisabled: value }))
        },
        false
      )
    )
  }

  watchReactiveConfig() {
    this.valtioUnsubs.push(
      this.onReactiveConfigUpdated('fetchPlayerSkins', value => {
        setSkinsConfig({ apiEnabled: value })
      })
    )
    this.valtioUnsubs.push(
      this.onReactiveConfigUpdated(
        'enableClientLight',
        enabled => {
          if (enabled) this.lightCoordinator.maybeSpawn()
          else this.lightCoordinator.terminate()
        },
        false
      )
    )
  }

  async processMessageQueue(source: string) {
    if (this.isProcessingQueue || this.messageQueue.length === 0) return
    this.logWorkerWork(`# ${source} processing queue`)
    if (
      // a block change result goes in now, not after waiting for a frame
      this.messageQueue.urgentLength === 0 &&
      this.lastRendered &&
      performance.now() - this.lastRendered > this.ONMESSAGE_TIME_LIMIT &&
      this.worldRendererConfig._experimentalSmoothChunkLoading &&
      this.renderingActive
    ) {
      const start = performance.now()
      await new Promise(resolve => {
        requestAnimationFrame(resolve)
      })
      this.logWorkerWork(`# processing got delayed by ${performance.now() - start}ms`)
    }
    this.isProcessingQueue = true

    const startTime = performance.now()
    let processedCount = 0

    while (this.messageQueue.length > 0) {
      const processingStopped = this.stopMesherMessagesProcessing
      if (!processingStopped) {
        const data = this.messageQueue.shift()!
        this.handleMessage(data)
        processedCount++
      }

      // Check if we've exceeded the time limit
      if (
        processingStopped ||
        (performance.now() - startTime > this.ONMESSAGE_TIME_LIMIT && this.renderingActive && this.worldRendererConfig._experimentalSmoothChunkLoading)
      ) {
        // If we have more messages and exceeded time limit, schedule next batch
        if (this.messageQueue.length > 0) {
          requestAnimationFrame(async () => {
            this.isProcessingQueue = false
            void this.processMessageQueue('queue-delay')
          })
          return
        }
        break
      }
    }

    this.isProcessingQueue = false
  }

  handleMessage(rawData: any) {
    const data = rawData as MesherMainEvent & {
      worldGeneration?: number
      lightPublicationVersion?: number
      clientLightRequestId?: number
      clientLightEditSeq?: number
      clientLightSessionEpoch?: number
    }
    if (!this.active) return
    if (isClientLightTraceMessage(rawData)) {
      ingestRemoteClientLightTraceMessage(rawData)
      return
    }
    this.mesherLogReader?.workerMessageReceived(data.type, data)
    const staleOwnerGeometry = this.lightCoordinator.rejectStaleOwnerGeometry(data)
    if (sectionTrace.enabled && data.type === 'geometry') {
      const { change, because } = (data as { unchanged?: boolean }).unchanged
        ? classifyUnchangedRemesh(data.key, staleOwnerGeometry)
        : classifyRemesh(data.key, (data as { geometry?: Record<string, unknown> }).geometry, staleOwnerGeometry)
      traceSection(data.key, {
        e: 'geometry',
        change,
        because,
        dropped: staleOwnerGeometry,
        indices: (data as { geometry?: { indicesCount?: number } }).geometry?.indicesCount,
        lightVersion: data.lightPublicationVersion,
        worker: data.workerIndex
      })
    }
    if (staleOwnerGeometry && data.type === 'geometry' && isClientLightTraceEnabled()) {
      recordClientLightTrace({
        phase: 'reject',
        sectionKey: data.key,
        requestId: data.clientLightRequestId,
        editSeq: data.clientLightEditSeq,
        sessionEpoch: data.clientLightSessionEpoch,
        lightVersion: data.lightPublicationVersion,
        worldGeneration: data.worldGeneration
      })
    }
    if ((data.type !== 'geometry' || !this.debugStopGeometryUpdate) && !staleOwnerGeometry) {
      const start = performance.now()
      this.handleWorkerMessage(data as WorkerReceive)
      this.workerCustomHandleTime += performance.now() - start
    }
    if (data.type === 'geometry') {
      if (!staleOwnerGeometry && isClientLightTraceEnabled()) {
        recordClientLightTrace({
          phase: 'receive',
          sectionKey: data.key,
          requestId: data.clientLightRequestId,
          editSeq: data.clientLightEditSeq,
          sessionEpoch: data.clientLightSessionEpoch,
          lightVersion: data.lightPublicationVersion,
          worldGeneration: data.worldGeneration,
          workerIndex: data.workerIndex
        })
      }
      this.logWorkerWork(() => `-> ${data.workerIndex} geometry ${data.key} ${JSON.stringify({ dataSize: JSON.stringify(data).length })}`)
      this.geometryReceiveCount[data.workerIndex] ??= 0
      this.geometryReceiveCount[data.workerIndex]++
      const { bytes, unchanged } = data as { bytes?: number; unchanged?: boolean }
      if (typeof bytes === 'number') this.geometryBytes[unchanged ? 'skipped' : 'received'] += bytes
      const chunkCoords = data.key.split(',').map(Number)
      this.lastChunkDistance = Math.max(...this.getDistance(new Vec3(chunkCoords[0], 0, chunkCoords[2])))
    }
    if (data.type === 'sectionFinished') {
      // on after load & unload section
      this.logWorkerWork(() => `<- ${data.workerIndex} sectionFinished ${data.key} ${JSON.stringify({ processTime: data.processTime })}`)
      const rejectedFinish = this.lightCoordinator.consumeRejectedFinish(data.key)
      if (!this.sectionsWaiting.has(data.key)) {
        console.debug(`sectionFinished for non-outstanding section ${data.key} (viewDistance=${this.viewDistance})`)
        if (sectionTrace.enabled) traceSection(data.key, { e: 'finished-no-request', rejectedFinish, worker: data.workerIndex })
        // The mesher meshed this section on its own (for example after update_light) and its mesh was thrown away: no request of ours is
        // behind it, so nothing else would ask for the covering mesh and the section stayed empty until something dirtied it again
        if (rejectedFinish) this.lightCoordinator.maybeDispatchCoveringRemesh(data.key)
        return
      }
      this.sectionsWaiting.set(data.key, this.sectionsWaiting.get(data.key)! - 1)
      if (this.sectionsWaiting.get(data.key) === 0) {
        this.sectionsWaiting.delete(data.key)
        // nothing in flight any more (an empty result never reaches the mesh manager, which clears it otherwise)
        this.blockChangedSections.delete(data.key)
        if (!rejectedFinish && !this.lightCoordinator.holdFinishForStaleMesh(data.key)) {
          this.lightCoordinator.forgetCovering(data.key)
          this.finishedSections[data.key] = true
        }
      }
      if (sectionTrace.enabled) {
        traceSection(data.key, {
          e: 'finished',
          rejectedFinish,
          waitingAfter: this.sectionsWaiting.get(data.key) ?? 0,
          marked: !!this.finishedSections[data.key],
          worker: data.workerIndex
        })
      }
      if (rejectedFinish) {
        this.lightCoordinator.maybeDispatchCoveringRemesh(data.key)
        if (!this.finishedSections[data.key]) return
      }

      const chunkCoords = data.key.split(',').map(Number)
      const chunkKey = `${chunkCoords[0]},${chunkCoords[2]}`
      if (this.loadedChunks[chunkKey]) {
        // ensure chunk data was added, not a neighbor chunk update
        let loaded = true
        const sectionHeight = this.getSectionHeight()
        for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += sectionHeight) {
          if (!this.finishedSections[`${chunkCoords[0]},${y},${chunkCoords[2]}`]) {
            loaded = false
            break
          }
        }
        if (loaded) {
          // CHUNK FINISHED
          this.finishedChunks[chunkKey] = true
          const CHUNK_SIZE = 16
          const gridKey = `${Math.floor(chunkCoords[0] / CHUNK_SIZE)},${Math.floor(chunkCoords[2] / CHUNK_SIZE)}`
          this.reactiveState.world.chunksLoaded[gridKey] = true
          this.renderUpdateEmitter.emit(`chunkFinished`, `${chunkCoords[0]},${chunkCoords[2]}`)
          this.checkAllFinished()
          // merge highest blocks by sections into highest blocks by chunks
          // for (let y = this.worldMinYRender; y < this.worldSizeParams.worldHeight; y += 16) {
          //   const sectionKey = `${chunkCoords[0]},${y},${chunkCoords[2]}`
          //   for (let x = 0; x < 16; x++) {
          //     for (let z = 0; z < 16; z++) {
          //       const posInsideKey = `${chunkCoords[0] + x},${chunkCoords[2] + z}`
          //       let block = null as HighestBlockInfo | null
          //       const highestBlock = this.highestBlocksBySections[sectionKey]?.[posInsideKey]
          //       if (!highestBlock) continue
          //       if (!block || highestBlock.y > block.y) {
          //         block = highestBlock
          //       }
          //       if (block) {
          //         this.highestBlocksByChunks[chunkKey] ??= {}
          //         this.highestBlocksByChunks[chunkKey][posInsideKey] = block
          //       }
          //     }
          //   }
          //   delete this.highestBlocksBySections[sectionKey]
          // }
        }
      }

      this.renderUpdateEmitter.emit('update')
      if (data.processTime) {
        this.workersProcessAverageTimeCount++
        this.workersProcessAverageTime =
          (this.workersProcessAverageTime * (this.workersProcessAverageTimeCount - 1) + data.processTime) / this.workersProcessAverageTimeCount
        this.maxWorkersProcessTime = Math.max(this.maxWorkersProcessTime, data.processTime)
      }
      if (typeof data.pre === 'number' && typeof data.wasm === 'number' && typeof data.post === 'number' && (data.pre > 0 || data.wasm > 0 || data.post > 0)) {
        const n = ++this.workersPhaseSampleCount
        this.workersPreAverageTime = (this.workersPreAverageTime * (n - 1) + data.pre) / n
        this.workersWasmAverageTime = (this.workersWasmAverageTime * (n - 1) + data.wasm) / n
        this.workersPostAverageTime = (this.workersPostAverageTime * (n - 1) + data.post) / n
        // Pre-stage substages — additive schema; treat undefined as 0 so
        // events from older mesher builds don't poison the running mean.
        const ptc = typeof data.preTargetConvert === 'number' ? data.preTargetConvert : 0
        const pnc = typeof data.preNeighborConvert === 'number' ? data.preNeighborConvert : 0
        const pncn = typeof data.preNeighborCount === 'number' ? data.preNeighborCount : 0
        const ptab = typeof data.preTypedArrayBuild === 'number' ? data.preTypedArrayBuild : 0
        const po = typeof data.preOther === 'number' ? data.preOther : 0
        const pch = typeof data.preCacheHits === 'number' ? data.preCacheHits : 0
        const pcm = typeof data.preCacheMisses === 'number' ? data.preCacheMisses : 0
        this.workersPreTargetConvertAverageTime = (this.workersPreTargetConvertAverageTime * (n - 1) + ptc) / n
        this.workersPreNeighborConvertAverageTime = (this.workersPreNeighborConvertAverageTime * (n - 1) + pnc) / n
        this.workersPreNeighborCountAverage = (this.workersPreNeighborCountAverage * (n - 1) + pncn) / n
        this.workersPreTypedArrayBuildAverageTime = (this.workersPreTypedArrayBuildAverageTime * (n - 1) + ptab) / n
        this.workersPreOtherAverageTime = (this.workersPreOtherAverageTime * (n - 1) + po) / n
        this.workersPreCacheHitsTotal += pch
        this.workersPreCacheMissesTotal += pcm
        if (typeof data.preWasmParseHits === 'number') this.workersPreWasmParseHitsTotal += data.preWasmParseHits
        if (typeof data.preWasmParseMisses === 'number') this.workersPreWasmParseMissesTotal += data.preWasmParseMisses
        if (this.worldRendererConfig.debugWasmPerf && n % WorldRendererCommon.PHASE_PERF_LOG_INTERVAL === 0) {
          const total = this.workersPreAverageTime + this.workersWasmAverageTime + this.workersPostAverageTime
          const prePct = total > 0 ? (this.workersPreAverageTime / total) * 100 : 0
          const wasmPct = total > 0 ? (this.workersWasmAverageTime / total) * 100 : 0
          const postPct = total > 0 ? (this.workersPostAverageTime / total) * 100 : 0
          const preAvg = this.workersPreAverageTime
          const tgtPct = preAvg > 0 ? (this.workersPreTargetConvertAverageTime / preAvg) * 100 : 0
          const nbrPct = preAvg > 0 ? (this.workersPreNeighborConvertAverageTime / preAvg) * 100 : 0
          const tabPct = preAvg > 0 ? (this.workersPreTypedArrayBuildAverageTime / preAvg) * 100 : 0
          const othPct = preAvg > 0 ? (this.workersPreOtherAverageTime / preAvg) * 100 : 0
          const nbrCnt = this.workersPreNeighborCountAverage
          const nbrPerAvg = nbrCnt > 0 ? this.workersPreNeighborConvertAverageTime / nbrCnt : 0
          const cacheTotal = this.workersPreCacheHitsTotal + this.workersPreCacheMissesTotal
          const cacheHitPct = cacheTotal > 0 ? (this.workersPreCacheHitsTotal / cacheTotal) * 100 : 0
          const wasmParseTotal = this.workersPreWasmParseHitsTotal + this.workersPreWasmParseMissesTotal
          const wasmParseHitPct = wasmParseTotal > 0 ? (this.workersPreWasmParseHitsTotal / wasmParseTotal) * 100 : 0
          // eslint-disable-next-line no-console
          console.log(
            `[wasm-mesher perf] n=${n} pre=${this.workersPreAverageTime.toFixed(2)}ms (${prePct.toFixed(1)}%) wasm=${this.workersWasmAverageTime.toFixed(2)}ms (${wasmPct.toFixed(1)}%) post=${this.workersPostAverageTime.toFixed(2)}ms (${postPct.toFixed(1)}%) | pre.targetConvert=${this.workersPreTargetConvertAverageTime.toFixed(2)}ms (${tgtPct.toFixed(1)}%) pre.neighborConvert=${this.workersPreNeighborConvertAverageTime.toFixed(2)}ms (${nbrPct.toFixed(1)}%) [n̄=${nbrCnt.toFixed(2)}, per-nbr=${nbrPerAvg.toFixed(2)}ms] pre.typedArrayBuild=${this.workersPreTypedArrayBuildAverageTime.toFixed(2)}ms (${tabPct.toFixed(1)}%) pre.other=${this.workersPreOtherAverageTime.toFixed(2)}ms (${othPct.toFixed(1)}%) | pre.cache hits=${this.workersPreCacheHitsTotal} misses=${this.workersPreCacheMissesTotal} (${cacheHitPct.toFixed(1)}% hit) | pre.wasmParse hits=${this.workersPreWasmParseHitsTotal} misses=${this.workersPreWasmParseMissesTotal} (${wasmParseHitPct.toFixed(1)}% hit)`
          )
        }
      }
    }

    if (data.type === 'blockStateModelInfo') {
      for (const [cacheKey, info] of Object.entries(data.info)) {
        this.blockStateModelInfo.set(cacheKey, info)
      }
    }

    if (data.type === 'heightmap') {
      const heightmap = new Int16Array(data.heightmap)
      this.reactiveState.world.heightmaps[data.key] = heightmap
    }

    if (data.type === 'neighborDataArrived') {
      const sectionHeight = this.getSectionHeight()
      this.dirtyReason = 'neighbor-data-arrived'
      for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += sectionHeight) {
        this.setSectionDirty(new Vec3(data.x, y, data.z))
      }
      this.dirtyReason = 'other'
    }
  }

  downloadMesherLog() {
    const a = document.createElement('a')
    a.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent(this.mesherLogger.contents.join('\n'))
    a.download = 'mesher.log'
    a.click()
  }

  checkAllFinished() {
    if (this.sectionsWaiting.size === 0) {
      this.reactiveState.world.mesherWork = false
    }
    // todo check exact surrounding chunks
    const allFinished = Object.keys(this.finishedChunks).length >= this.chunksLength
    if (allFinished) {
      this.allChunksLoaded?.()
      this.allChunksFinished = true
      this.allLoadedIn ??= Date.now() - this.initialChunkLoadWasStartedIn!
    }
    this.updateChunksStats()
  }

  changeHandSwingingState(isAnimationPlaying: boolean, isLeftHand: boolean): void {}

  abstract handleWorkerMessage(data: WorkerReceive): void

  abstract updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void

  abstract render(): void

  /**
   * Optionally update data that are depedendent on the viewer position
   */
  updatePosDataChunk?(key: string): void

  allChunksLoaded?(): void

  timeUpdated?(newTime: number): void

  moonPhaseUpdated?(phase: number): void

  /** Called when day-cycle sky-light bucket changes; Three.js overrides to remesh. */
  protected onDayCycleSkyLightChanged?(_skyLight: number): void

  biomeUpdated?(biome: any): void

  biomeReset?(): void

  updateViewerPosition(pos: Vec3) {
    this.viewerChunkPosition = pos
    for (const [key, value] of Object.entries(this.loadedChunks)) {
      if (!value) continue
      this.updatePosDataChunk?.(key)
    }
    const gridX = Math.floor(pos.x / 16)
    const gridZ = Math.floor(pos.z / 16)
    if (gridX !== this.lastViewerChunkGridX || gridZ !== this.lastViewerChunkGridZ) {
      this.lastViewerChunkGridX = gridX
      this.lastViewerChunkGridZ = gridZ
      this.sendWorkers({ type: 'viewerChunkPosition', x: gridX, z: gridZ } as WorkerSend)
      this.onViewerChunkPositionChanged()
      this.replayRangeSkippedSections()
    }
  }

  /** Sends again the remesh requests that were dropped for being out of range and are in range of the camera's chunk now. */
  private replayRangeSkippedSections() {
    if (!this.workers.length || this.rangeSkipped.size === 0) return
    const ready = this.rangeSkipped.takeInRange(
      (x, z) => {
        const [dx, dz] = this.getDistance(new Vec3(x, 0, z))
        return dx <= this.viewDistance && dz <= this.viewDistance
      },
      (x, z) => !!this.loadedChunks[`${x},${z}`]
    )
    for (const section of ready) {
      if (sectionTrace.enabled) traceSection(`${section.x},${section.y},${section.z}`, { e: 'dirty-replayed' })
      this.setSectionDirty(new Vec3(section.x, section.y, section.z))
    }
  }

  /**
   * Fired only when the viewer crosses a chunk-grid boundary.
   * Three subclass overrides this to refresh the near-first reveal gate.
   */
  protected onViewerChunkPositionChanged(): void {
    // overridden by WorldRendererThree
  }

  sendWorkers(message: WorkerSend) {
    for (const worker of this.workers) {
      worker.postMessage(message)
    }
  }

  getDistance(posAbsolute: Vec3) {
    const [botX, botZ] = chunkPos(this.viewerChunkPosition!)
    const CHUNK_SIZE = 16
    const dx = Math.abs(botX - Math.floor(posAbsolute.x / CHUNK_SIZE))
    const dz = Math.abs(botZ - Math.floor(posAbsolute.z / CHUNK_SIZE))
    return [dx, dz] as [number, number]
  }

  abstract updateShowChunksBorder(value: boolean): void

  resetWorld() {
    this.lightCoordinator.interactiveSections.clear()
    // destroy workers
    for (const worker of this.workers) {
      worker.terminate()
    }
    this.workers = []
    this.lightCoordinator.terminate()
  }

  async resetWorkers() {
    this.resetWorld()

    // for workers in single file build
    if (typeof document !== 'undefined' && document?.readyState === 'loading') {
      await new Promise(resolve => {
        document.addEventListener('DOMContentLoaded', resolve)
      })
    }

    this.initWorkers()
    this.active = true
    this.syncMesherPoolSnapshot()

    this.sendMesherMcData()
  }

  getMesherConfig(): MesherConfig {
    const timeOfDay = this.timeOfTheDay
    const skyLight = timeOfDay < 0 || timeOfDay > 24_000 ? 15 : calculateSkyLightSimple(timeOfDay)
    return {
      version: this.version,
      enableLighting: this.worldRendererConfig.enableLighting,
      skyLight,
      smoothLighting: this.worldRendererConfig.smoothLighting,
      shadingTheme: this.worldRendererConfig.shadingTheme,
      cardinalLight: this.worldRendererConfig.cardinalLight,
      outputFormat: this.outputFormat,
      // textureSize: this.resourcesManager.currentResources!.blocksAtlasParser.atlas.latest.width,
      debugModelVariant: this.worldRendererConfig.debugModelVariant,
      clipWorldBelowY: this.worldRendererConfig.clipWorldBelowY,
      disableBlockEntityTextures: !this.worldRendererConfig.extraBlockRenderers,
      worldMinY: this.worldMinYRender,
      worldMaxY: this.worldMaxYRender,
      disableConversionCache: this.worldRendererConfig.disableMesherConversionCache,
      shaderCubeBlocks: this.isShaderCubeBlocksEnabled(),
      shaderCubeCutout: this.isShaderCubeCutoutEnabled()
    }
  }

  sendMesherMcData() {
    const allMcData = this.resourcesManager.currentResources.mcData
    meshersSendMcData(this.workers, this.version, dynamicMcDataFiles, allMcData)
    this.logWorkerWork('# mcData sent')
  }

  async updateAssetsData() {
    const resources = this.resourcesManager.currentResources

    if (this.workers.length === 0) throw new Error('workers not initialized yet')
    for (const [i, worker] of this.workers.entries()) {
      const { blockstatesModels } = resources

      worker.postMessage({
        type: 'mesherData',
        workerIndex: i,
        blocksAtlas: {
          latest: resources.blocksAtlasJson
        },
        blockstatesModels,
        config: this.getMesherConfig()
      })
    }

    if (this.lastViewerChunkGridX !== undefined && this.lastViewerChunkGridZ !== undefined) {
      this.sendWorkers({ type: 'viewerChunkPosition', x: this.lastViewerChunkGridX, z: this.lastViewerChunkGridZ } as WorkerSend)
    }
    this.logWorkerWork('# mesherData sent')
    console.log('textures loaded')
  }

  getSectionHeight() {
    return SECTION_HEIGHT
  }

  get worldMinYRender() {
    const sectionHeight = this.getSectionHeight()
    return Math.floor(Math.max(this.worldSizeParams.minY, this.worldRendererConfig.clipWorldBelowY ?? -Infinity) / sectionHeight) * sectionHeight
  }

  /** Exclusive top of the rendered section grid (world Y, not a height). */
  get worldMaxYRender() {
    return this.worldSizeParams.minY + this.worldSizeParams.worldHeight
  }

  updateChunksStats() {
    const loadedChunks = Object.keys(this.finishedChunks)
    this.displayOptions.nonReactiveState.world.chunksLoadedCount = loadedChunks.length
    this.displayOptions.nonReactiveState.world.chunksTotalNumber = this.chunksLength
    this.reactiveState.world.allChunksLoaded = this.allChunksFinished

    const text = `Q: ${this.messageQueue.length} ${Object.keys(this.loadedChunks).length}/${Object.keys(this.finishedChunks).length}/${this.chunksLength} chunks (${this.workers.length}:${this.workersProcessAverageTime.toFixed(0)}ms/${this.geometryReceiveCountPerSec}ss/${this.allLoadedIn?.toFixed(1) ?? '-'}s)`
    this.chunksFullInfo = text
    this.displayOptions.nonReactiveState.world.chunksFullInfo = text
    updateStatText('downloaded-chunks', text)
  }

  addColumn(x: number, z: number, chunk: any, isLightUpdate: boolean) {
    this.forgetRecentBlockStates(x, z)
    if (!this.active) return
    if (this.workers.length === 0) throw new Error('workers not initialized yet')
    this.initialChunksLoad = false
    this.initialChunkLoadWasStartedIn ??= Date.now()
    this.loadedChunks[`${x},${z}`] = true
    this.updateChunksStats()

    const chunkKey = `${x},${z}`
    const loadLog = this.columnLoadLog.get(chunkKey) ?? []
    loadLog.push({ time: Date.now(), light: !!isLightUpdate })
    if (loadLog.length > 6) loadLog.shift()
    this.columnLoadLog.set(chunkKey, loadLog)
    const customBlockModels = this.protocolCustomBlocks.get(chunkKey)

    for (const worker of this.workers) {
      worker.postMessage({
        type: 'chunk',
        x,
        z,
        chunk,
        customBlockModels: customBlockModels || undefined,
        isLightUpdate
      })
    }
    // WASM mesher pushes heightmaps from `processColumnTick` after each
    // column tick — the main thread no longer requests them on chunk load
    // (would double-compute and starve the WASM hot loop). The JS mesher
    // still needs the explicit request because it has no per-tick column
    // pass.
    if (!this.worldRendererConfig.wasmMesher) {
      this.workers[0].postMessage({
        type: 'getHeightmap',
        x,
        z
      })
    }
    this.logWorkerWork(
      () =>
        `-> chunk ${JSON.stringify({ x, z, chunkLength: chunk.length, customBlockModelsLength: customBlockModels ? Object.keys(customBlockModels).length : 0 })}`
    )
    this.mesherLogReader?.chunkReceived(x, z, chunk.length)
    // parsed once here for every main-thread consumer (each parsed the JSON on its own before)
    let column: unknown = chunk
    try {
      column = parseColumn(this.version, chunk)
    } catch {}
    this.cameraCollisionBlockCache.ingestColumn(x, z, column)
    this.rendererLightCache.ingestColumn(x, z, column)
    this.columnsIngestedForLight++
    this.lightCoordinator.session?.ingestColumn({
      chunkX: x,
      chunkZ: z,
      chunkJson: column,
      version: this.version,
      worldMinY: this.worldSizeParams.minY,
      worldHeight: this.worldSizeParams.worldHeight,
      // light is part of the chunk packet since 1.18; older versions send it in update_light packets, which reach client light on their own
      trustedLight:
        this.worldRendererConfig.trustColumnLight && versionToNumber(this.version) >= versionToNumber('1.18')
          ? this.rendererLightCache.columnLightForOwner(x, z)
          : undefined
    })
    const sectionHeight = this.getSectionHeight()
    const CHUNK_SIZE = 16

    for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += sectionHeight) {
      const loc = new Vec3(x, y, z)
      this.dirtyReason = isLightUpdate ? 'column-light-update' : 'column-own'
      this.setSectionDirty(loc)
      if (this.neighborChunkUpdates && (!isLightUpdate || this.worldRendererConfig.smoothLighting)) {
        this.dirtyReason = isLightUpdate ? 'neighbor-of-light-update' : 'neighbor-of-new-column'
        this.setSectionDirty(loc.offset(-CHUNK_SIZE, 0, 0))
        this.setSectionDirty(loc.offset(CHUNK_SIZE, 0, 0))
        this.setSectionDirty(loc.offset(0, 0, -CHUNK_SIZE))
        this.setSectionDirty(loc.offset(0, 0, CHUNK_SIZE))
      }
    }
    this.dirtyReason = 'other'
  }

  markAsLoaded(x, z) {
    this.loadedChunks[`${x},${z}`] = true
    this.finishedChunks[`${x},${z}`] = true
    this.logWorkerWork(`-> markAsLoaded ${JSON.stringify({ x, z })}`)
    // Mirror the main meshing path so the near-first reveal gate can
    // re-evaluate any farther chunks blocked by this column.
    this.renderUpdateEmitter.emit('chunkFinished', `${x},${z}`)
    this.checkAllFinished()
  }

  removeColumn(x, z, opts?: { preserveClientLight?: boolean }) {
    this.forgetRecentBlockStates(x, z)
    delete this.loadedChunks[`${x},${z}`]
    this.rangeSkipped.forgetColumn(x, z)
    this.columnLoadLog.delete(`${x},${z}`)
    // Cancel any pending heightmap debounce for this chunk
    const debounceKey = `${x},${z}`
    const pendingTimer = this.heightmapDebounceTimers.get(debounceKey)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      this.heightmapDebounceTimers.delete(debounceKey)
    }
    // Cancel any pending geometry throttle timers for sections in this chunk
    for (const key of this.sectionDirtyDeadlines.keys()) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) {
        this.sectionDirtyDeadlines.delete(key)
        this.sectionDirtyCount.delete(key)
        this.sectionDirtyPendingArgs.delete(key)
        this.sectionDirtyLightMeta.delete(key)
      }
    }
    for (const key of this.blockChangedSections) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) this.blockChangedSections.delete(key)
    }
    for (const key of this.installedGeometryIds.keys()) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) this.installedGeometryIds.delete(key)
    }
    for (const key of this.forceGeometrySections) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) this.forceGeometrySections.delete(key)
    }
    for (let i = 0; i < this.workers.length; i++) {
      this.toWorkerMessagesQueue[i] ??= []
      this.toWorkerMessagesQueue[i].push({ type: 'unloadChunk', x, z })
    }
    this.dispatchMessages()
    this.logWorkerWork(`-> unloadChunk ${JSON.stringify({ x, z })}`)
    delete this.finishedChunks[`${x},${z}`]
    this.allChunksFinished = Object.keys(this.finishedChunks).length === this.chunksLength
    if (Object.keys(this.finishedChunks).length === 0) {
      this.allLoadedIn = undefined
      this.initialChunkLoadWasStartedIn = undefined
    }
    const sectionHeight = this.getSectionHeight()
    for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += sectionHeight) {
      const sectionKey = `${x},${y},${z}`
      const waitingCount = this.sectionsWaiting.get(sectionKey)
      if (waitingCount !== undefined && waitingCount > 0) {
        console.debug(
          `[removeColumn] clearing non-zero sectionsWaiting for ${sectionKey}: ${waitingCount} (chunk ${x},${z}, viewDistance=${this.viewDistance})`
        )
      }
      this.sectionsWaiting.delete(sectionKey)
      this.lightCoordinator.forgetInteractiveSection(sectionKey)
      delete this.finishedSections[sectionKey]
    }
    this.highestBlocksByChunks.delete(`${x},${z}`)
    this.cameraCollisionBlockCache.removeColumn(x, z)
    this.rendererLightCache.removeColumn(x, z)
    this.lightCoordinator.onColumnRemoved(x, z, opts)
    const heightmapKey = `${Math.floor(x / 16)},${Math.floor(z / 16)}`
    delete this.reactiveState.world.heightmaps[heightmapKey]

    this.updateChunksStats()

    if (Object.keys(this.loadedChunks).length === 0) {
      this.mesherLogger.contents = []
      this.logWorkerWork('# all chunks unloaded. New log started')
      void this.mesherLogReader?.maybeStartReplay()
    }
  }

  setBlockStateId(pos: Vec3, stateId: number | undefined, needAoRecalculation = true) {
    const set = async () => {
      const CHUNK_SIZE = 16
      const sectionX = Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE
      const sectionZ = Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE
      if (this.queuedChunks.has(`${sectionX},${sectionZ}`)) {
        await new Promise<void>(resolve => {
          this.queuedFunctions.push(() => {
            resolve()
          })
        })
      }
      if (!this.loadedChunks[`${sectionX},${sectionZ}`]) {
        // console.debug('[should be unreachable] setBlockStateId called for unloaded chunk', pos)
      }
      this.setBlockStateIdInner(pos, stateId, needAoRecalculation)
    }
    void set()
  }

  updateEntity(e: any, isUpdate = false) {}

  abstract updatePlayerEntity?(e: any): void

  lightUpdate(chunkX: number, chunkZ: number) {}

  connect(worldView: WorldViewWorker) {
    const worldEmitter = worldView
    const signal = this.abortController.signal

    bindAbortableListener(
      worldEmitter,
      'entity',
      e => {
        this.updateEntity(e, false)
      },
      signal
    )
    bindAbortableListener(
      worldEmitter,
      'entityMoved',
      e => {
        this.updateEntity(e, true)
      },
      signal
    )
    bindAbortableListener(
      worldEmitter,
      'playerEntity',
      e => {
        this.updatePlayerEntity?.(e)
      },
      signal
    )

    /**
     * Columns waiting to be added, in arrival order. They are collected for `addChunksBatchWaitTime`, then added in slices of about
     * ADD_COLUMNS_SLICE_MS: adding a whole batch in one task (parse, light caches, mesher messages) took 14-16 ms on an iPhone 14 Pro.
     */
    const pendingColumns = [] as Array<{ args: Parameters<WorldRendererCommon['addColumn']>; incarnation: number }>
    let addColumnsTimer: ReturnType<typeof setTimeout> | undefined
    const addPendingColumns = () => {
      addColumnsTimer = undefined
      const start = performance.now()
      while (pendingColumns.length > 0) {
        const { args, incarnation } = pendingColumns.shift()!
        const key = `${args[0]},${args[1]}`
        // a block update of this column waits until its last queued copy is added
        if (!pendingColumns.some(p => p.args[0] === args[0] && p.args[1] === args[1])) this.queuedChunks.delete(key)
        if (this.columnIncarnationFor(key) === incarnation) this.addColumn(...args)
        if (pendingColumns.length > 0 && performance.now() - start >= ADD_COLUMNS_SLICE_MS) {
          addColumnsTimer = setTimeout(addPendingColumns, 0)
          return
        }
      }
      for (const fn of this.queuedFunctions) {
        fn()
      }
      this.queuedFunctions = []
    }
    signal.addEventListener('abort', () => clearTimeout(addColumnsTimer))
    bindAbortableListener(
      worldEmitter,
      'loadChunk',
      ({ x, z, chunk, worldConfig, isLightUpdate }) => {
        this.worldSizeParams = worldConfig
        this.cameraCollisionBlockCache.setWorldBounds(worldConfig.minY, worldConfig.worldHeight)
        this.rendererLightCache.setWorldBounds(worldConfig.minY, worldConfig.worldHeight)
        this.queuedChunks.add(`${x},${z}`)
        pendingColumns.push({ args: [x, z, chunk, isLightUpdate], incarnation: this.columnIncarnationFor(`${x},${z}`) })
        addColumnsTimer ??= setTimeout(addPendingColumns, this.worldRendererConfig.addChunksBatchWaitTime)
      },
      signal
    )
    // todo remove and use other architecture instead so data flow is clear
    bindAbortableListener(
      worldEmitter,
      'blockEntities',
      blockEntities => {
        this.blockEntities = blockEntities
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'unloadChunk',
      ({ x, z, preserveClientLight }) => {
        this.removeColumn(x, z, { preserveClientLight })
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'blockUpdate',
      ({ pos, stateId }) => {
        this.setBlockStateId(new Vec3(pos.x, pos.y, pos.z), stateId)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'chunkPosUpdate',
      ({ pos }) => {
        this.updateViewerPosition(pos)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'end',
      () => {
        this.worldStop?.()
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'renderDistance',
      d => {
        this.viewDistance = d
        this.chunksLength = d === 0 ? 1 : generateSpiralMatrix(d).length
        this.allChunksFinished = Object.keys(this.finishedChunks).length === this.chunksLength
        this.onRenderDistanceChanged?.(d)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'markAsLoaded',
      ({ x, z }) => {
        this.markAsLoaded(x, z)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'updateLight',
      ({ pos }) => {
        this.lightUpdate(pos.x, pos.z)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'onWorldSwitch',
      () => {
        this.cameraCollisionBlockCache.clear()
        this.rendererLightCache.clear()
        for (const fn of this.onWorldSwitched) {
          try {
            fn()
          } catch (e) {
            setTimeout(() => {
              console.log('[Renderer Backend] Error in onWorldSwitched:')
              throw e
            }, 0)
          }
        }
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'time',
      timeOfDay => {
        if (!this.worldRendererConfig.dayCycle) {
          return
        }
        this.timeUpdated?.(timeOfDay)

        this.timeOfTheDay = timeOfDay

        const skyLight = timeOfDay < 0 || timeOfDay > 24_000 ? 15 : calculateSkyLightSimple(timeOfDay)
        if (this.lastMesherSkyLight === skyLight) return
        this.lastMesherSkyLight = skyLight
        if (this.workers.length > 0) {
          this.sendWorkers({ config: { skyLight } } as WorkerSend)
        }
        this.onDayCycleSkyLightChanged?.(skyLight)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'moonPhase',
      phase => {
        this.moonPhaseUpdated?.(phase)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'biomeUpdate',
      ({ biome }) => {
        this.biomeUpdated?.(biome)
      },
      signal
    )

    bindAbortableListener(
      worldEmitter,
      'biomeReset',
      () => {
        this.biomeReset?.()
      },
      signal
    )
  }

  setBlockStateIdInner(pos: Vec3, stateId: number | undefined, needAoRecalculation = true) {
    if (stateId !== undefined) {
      const posKey = `${pos.x},${pos.y},${pos.z}`
      if (this.recentBlockStates.get(posKey) === stateId) return
      this.recentBlockStates.delete(posKey)
      this.recentBlockStates.set(posKey, stateId)
      if (this.recentBlockStates.size > 512) this.recentBlockStates.delete(this.recentBlockStates.keys().next().value!)
    }
    const CHUNK_SIZE = 16
    const chunkKey = `${Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE}`
    const blockPosKey = `${pos.x},${pos.y},${pos.z}`
    const customBlockModels = this.protocolCustomBlocks.get(chunkKey) || {}

    for (const worker of this.workers) {
      worker.postMessage({
        type: 'blockUpdate',
        pos,
        stateId,
        customBlockModels
      })
    }
    // Re-request heightmap for the affected chunk after block change (debounced)
    if (this.anyModuleRequiresHeightmap()) {
      const chunkCornerX = Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE
      const chunkCornerZ = Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE
      const chunkKey2 = `${chunkCornerX},${chunkCornerZ}`
      // WASM mesher pushes heightmaps from `processColumnTick`, so the
      // block-update path doesn't need an explicit re-request — the next
      // column tick will repush the recomputed heightmap.
      if (!this.worldRendererConfig.wasmMesher) {
        const existing = this.heightmapDebounceTimers.get(chunkKey2)
        if (existing) clearTimeout(existing)
        this.heightmapDebounceTimers.set(
          chunkKey2,
          setTimeout(() => {
            this.heightmapDebounceTimers.delete(chunkKey2)
            this.workers[0]?.postMessage({ type: 'getHeightmap', x: chunkCornerX, z: chunkCornerZ })
          }, 100)
        )
      }
    }
    this.logWorkerWork(`-> blockUpdate ${JSON.stringify({ pos, stateId, customBlockModels })}`)
    if (stateId !== undefined) {
      this.cameraCollisionBlockCache.setBlockStateId(pos.x, pos.y, pos.z, stateId)
    }
    this.lightCoordinator.noteBlockChange(pos, stateId, this.neighborChunkUpdates)
    this.lightCoordinator.nextDirtyUrgent = true
    try {
      this.setSectionDirty(pos, true, true)
      if (this.neighborChunkUpdates) {
        const CHUNK_SIZE = 16
        const sectionHeight = this.getSectionHeight()
        if ((pos.x & 15) === 0) this.setSectionDirty(pos.offset(-CHUNK_SIZE, 0, 0), true, true)
        if ((pos.x & 15) === 15) this.setSectionDirty(pos.offset(CHUNK_SIZE, 0, 0), true, true)
        if ((pos.y & (sectionHeight - 1)) === 0) this.setSectionDirty(pos.offset(0, -sectionHeight, 0), true, true)
        if ((pos.y & (sectionHeight - 1)) === sectionHeight - 1) this.setSectionDirty(pos.offset(0, sectionHeight, 0), true, true)
        if ((pos.z & 15) === 0) this.setSectionDirty(pos.offset(0, 0, -CHUNK_SIZE), true, true)
        if ((pos.z & 15) === 15) this.setSectionDirty(pos.offset(0, 0, CHUNK_SIZE), true, true)

        if (needAoRecalculation) {
          // top view neighbors
          if ((pos.x & 15) === 0 && (pos.z & 15) === 0) this.setSectionDirty(pos.offset(-CHUNK_SIZE, 0, -CHUNK_SIZE), true, true)
          if ((pos.x & 15) === 15 && (pos.z & 15) === 0) this.setSectionDirty(pos.offset(CHUNK_SIZE, 0, -CHUNK_SIZE), true, true)
          if ((pos.x & 15) === 0 && (pos.z & 15) === 15) this.setSectionDirty(pos.offset(-CHUNK_SIZE, 0, CHUNK_SIZE), true, true)
          if ((pos.x & 15) === 15 && (pos.z & 15) === 15) this.setSectionDirty(pos.offset(CHUNK_SIZE, 0, CHUNK_SIZE), true, true)

          // side view neighbors (but ignore updates above)
          // z view neighbors
          if ((pos.x & 15) === 0 && (pos.y & (sectionHeight - 1)) === 0) this.setSectionDirty(pos.offset(-CHUNK_SIZE, -sectionHeight, 0), true, true)
          if ((pos.x & 15) === 15 && (pos.y & (sectionHeight - 1)) === 0) this.setSectionDirty(pos.offset(CHUNK_SIZE, -sectionHeight, 0), true, true)

          // x view neighbors
          if ((pos.z & 15) === 0 && (pos.y & (sectionHeight - 1)) === 0) this.setSectionDirty(pos.offset(0, -sectionHeight, -CHUNK_SIZE), true, true)
          if ((pos.z & 15) === 15 && (pos.y & (sectionHeight - 1)) === 0) this.setSectionDirty(pos.offset(0, -sectionHeight, CHUNK_SIZE), true, true)

          // x & z neighbors
          if ((pos.y & (sectionHeight - 1)) === 0 && (pos.x & 15) === 0 && (pos.z & 15) === 0)
            this.setSectionDirty(pos.offset(-CHUNK_SIZE, -sectionHeight, -CHUNK_SIZE), true, true)
          if ((pos.y & (sectionHeight - 1)) === 0 && (pos.x & 15) === 15 && (pos.z & 15) === 0)
            this.setSectionDirty(pos.offset(CHUNK_SIZE, -sectionHeight, -CHUNK_SIZE), true, true)
          if ((pos.y & (sectionHeight - 1)) === 0 && (pos.x & 15) === 0 && (pos.z & 15) === 15)
            this.setSectionDirty(pos.offset(-CHUNK_SIZE, -sectionHeight, CHUNK_SIZE), true, true)
          if ((pos.y & (sectionHeight - 1)) === 0 && (pos.x & 15) === 15 && (pos.z & 15) === 15)
            this.setSectionDirty(pos.offset(CHUNK_SIZE, -sectionHeight, CHUNK_SIZE), true, true)
        }
      }
    } finally {
      this.lightCoordinator.nextDirtyUrgent = false
    }
  }

  abstract worldStop?()

  queueAwaited = false
  toWorkerMessagesQueue = {} as { [workerIndex: string]: any[] }

  getWorkerNumber(pos: Vec3, updateAction = false) {
    const CHUNK_SIZE = 16
    const sectionHeight = this.getSectionHeight()
    const dedicated = this.worldRendererConfig.dedicatedChangeWorker

    if (dedicated && this.workers.length > 1) {
      // WASM column meshing must keep all vertical sections of a chunk
      // column on one worker — skip dedicated change worker to avoid
      // concurrent column meshing across different workers.
      if (this.worldRendererConfig.wasmMesher) {
        return mod(Math.floor(pos.x / CHUNK_SIZE) + Math.floor(pos.z / CHUNK_SIZE), this.workers.length)
      }
      if (updateAction) {
        const key = `${Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(pos.y / sectionHeight) * sectionHeight},${Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE}`
        const busy = this.sectionsWaiting.get(key) && !this.finishedSections[key]
        if (busy) {
          // Section is already being meshed by a general worker — route
          // the update to the same worker to avoid concurrent meshing.
          const generalWorkers = this.workers.length - 1
          return mod(Math.floor(pos.x / CHUNK_SIZE) + Math.floor(pos.y / sectionHeight) + Math.floor(pos.z / CHUNK_SIZE), generalWorkers)
        }
        return this.workers.length - 1
      }
      const generalWorkers = this.workers.length - 1
      return mod(Math.floor(pos.x / CHUNK_SIZE) + Math.floor(pos.y / sectionHeight) + Math.floor(pos.z / CHUNK_SIZE), generalWorkers)
    }

    if (this.worldRendererConfig.wasmMesher) {
      // WASM column meshing must keep all vertical sections of a chunk column
      // on one worker. Hash by x/z only and bypass the change-worker shortcut
      // so block edits cannot remesh the same column concurrently on worker 0.
      return mod(Math.floor(pos.x / CHUNK_SIZE) + Math.floor(pos.z / CHUNK_SIZE), this.workers.length)
    }
    if (updateAction) {
      const key = `${Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(pos.y / sectionHeight) * sectionHeight},${Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE}`
      const cantUseChangeWorker = this.sectionsWaiting.get(key) && !this.finishedSections[key]
      if (!cantUseChangeWorker) return 0
    }

    return mod(Math.floor(pos.x / CHUNK_SIZE) + Math.floor(pos.y / sectionHeight) + Math.floor(pos.z / CHUNK_SIZE), this.workers.length)
  }

  async debugGetWorkerCustomBlockModel(pos: Vec3) {
    const data = [] as Array<Promise<string>>
    for (const worker of this.workers) {
      data.push(
        new Promise(resolve => {
          worker.addEventListener('message', e => {
            if (e.data.type === 'customBlockModel') {
              resolve(e.data.customBlockModel)
            }
          })
        })
      )
      worker.postMessage({
        type: 'getCustomBlockModel',
        pos
      })
    }
    return Promise.all(data)
  }

  setSectionDirty(pos: Vec3, value = true, useChangeWorker = false) {
    // value false is used for unloading chunks
    if (!this.forceCallFromMesherReplayer && this.mesherLogReader) return

    if (this.viewDistance === -1) throw new Error('viewDistance not set')

    const distance = this.getDistance(pos)
    // todo shouldnt we check loadedChunks instead?
    if (!this.workers.length) return
    if (distance[0] > this.viewDistance || distance[1] > this.viewDistance) {
      if (value) {
        const sectionHeight = this.getSectionHeight()
        if (sectionTrace.enabled) {
          const x = Math.floor(pos.x / 16) * 16
          const z = Math.floor(pos.z / 16) * 16
          traceSection(`${x},${Math.floor(pos.y / sectionHeight) * sectionHeight},${z}`, {
            e: 'dirty-skipped',
            distance,
            viewerChunk: chunkPos(this.viewerChunkPosition!),
            viewDistance: this.viewDistance,
            columnLoaded: !!this.loadedChunks[`${x},${z}`]
          })
        }
        this.rangeSkipped.add(Math.floor(pos.x / 16) * 16, Math.floor(pos.y / sectionHeight) * sectionHeight, Math.floor(pos.z / 16) * 16)
      }
      return
    }

    // When unloading chunks (value=false) — always immediate, no throttle
    if (!value) {
      this._dispatchDirtyImmediate(pos, value, useChangeWorker)
      return
    }

    const CHUNK_SIZE = 16
    const sectionHeight = this.getSectionHeight()
    const key = `${Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(pos.y / sectionHeight) * sectionHeight},${Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE}`
    // useChangeWorker is set only for block changes
    if (useChangeWorker) this.blockChangedSections.add(key)
    if (sectionTrace.enabled) {
      noteDirtyReason(
        key,
        this.lightCoordinator.nextDirtyLightMeta.lightPublicationVersion == null ? (useChangeWorker ? 'block-change' : this.dirtyReason) : 'light-publication'
      )
    }

    this.sectionDirtyLightMeta ??= new Map()
    if (this.lightCoordinator.nextDirtyLightMeta.lightPublicationVersion != null) {
      const prev = this.sectionDirtyLightMeta.get(key)
      const incomingVersion = this.lightCoordinator.nextDirtyLightMeta.lightPublicationVersion
      if (!prev || incomingVersion >= prev.lightPublicationVersion) {
        this.sectionDirtyLightMeta.set(key, {
          lightPublicationVersion: incomingVersion,
          worldGeneration: this.lightCoordinator.nextDirtyLightMeta.worldGeneration
        })
      }
    }

    if (this.lightCoordinator.nextDirtyLightMeta.lightPublicationVersion != null || this.lightCoordinator.nextDirtyUrgent) {
      this._dispatchDirtyImmediate(pos, value, useChangeWorker)
      this.sectionDirtyDeadlines.delete(key)
      this.sectionDirtyCount.delete(key)
      this.sectionDirtyPendingArgs.delete(key)
      return
    }

    const currentCount = (this.sectionDirtyCount.get(key) ?? 0) + 1
    this.sectionDirtyCount.set(key, currentCount)

    if (currentCount <= WorldRendererCommon.GEOMETRY_THROTTLE_THRESHOLD) {
      // First request in window — dispatch immediately for instant feedback
      this._dispatchDirtyImmediate(pos, value, useChangeWorker)

      // Schedule trailing dispatch after throttle window
      this.openSectionDirtyWindow(key)
    } else {
      // Subsequent requests — throttle: store latest args, existing timer will dispatch
      this.sectionDirtyPendingArgs.set(key, {
        pos,
        value,
        useChangeWorker,
        urgent: this.lightCoordinator.nextDirtyUrgent || this.sectionDirtyPendingArgs.get(key)?.urgent
      })

      this.openSectionDirtyWindow(key)
    }
  }

  /**
   * The mesher said a section's mesh is unchanged, but the mesh it compared with is not the one shown (it was replaced or dropped meanwhile):
   * ask for the full mesh again.
   */
  requestFullGeometry(key: string) {
    const [x, y, z] = key.split(',').map(Number)
    if (!this.loadedChunks[`${x},${z}`]) return
    this.forceGeometrySections.add(key)
    this._dispatchDirtyImmediate(new Vec3(x!, y!, z!), true, false)
  }

  /** the column's blocks were replaced (new chunk data) or unloaded: a later change to the same state must be applied again */
  private forgetRecentBlockStates(columnX: number, columnZ: number) {
    if (this.recentBlockStates.size === 0) return
    for (const key of this.recentBlockStates.keys()) {
      const [bx, , bz] = key.split(',').map(Number)
      if (Math.floor(bx! / 16) * 16 === columnX && Math.floor(bz! / 16) * 16 === columnZ) this.recentBlockStates.delete(key)
    }
  }

  /**
   * Where a section's remesh is in the pipeline, for logs about a late one: held by the main-thread dirty throttle, requested from a worker
   * (count of requests in flight), results already back but still queued on the main thread, and the queue length.
   */
  describeSectionPipeline(key: string) {
    return {
      throttled: this.sectionDirtyPendingArgs.has(key),
      inFlight: this.sectionsWaiting.get(key) ?? 0,
      queuedOnMain: this.messageQueue.countKey(key),
      mainQueueLength: this.messageQueue.length
    }
  }

  /** Starts the section's throttle window unless one is open: when it ends, the latest throttled request is dispatched. */
  private openSectionDirtyWindow(key: string) {
    if (this.sectionDirtyDeadlines.has(key)) return
    this.sectionDirtyDeadlines.set(key, Date.now() + WorldRendererCommon.GEOMETRY_THROTTLE_DELAY)
    this.sectionDirtyFlushTimer ??= setTimeout(() => this.flushSectionDirtyWindows(), WorldRendererCommon.GEOMETRY_THROTTLE_DELAY)
  }

  private flushSectionDirtyWindows() {
    this.sectionDirtyFlushTimer = undefined
    const now = Date.now()
    for (const [key, deadline] of this.sectionDirtyDeadlines) {
      // 1 ms of slack: a timer can fire within the same millisecond tick as its deadline
      if (deadline - now > 1) {
        this.sectionDirtyFlushTimer = setTimeout(() => this.flushSectionDirtyWindows(), deadline - now)
        return
      }
      this.sectionDirtyDeadlines.delete(key)
      const args = this.sectionDirtyPendingArgs.get(key)
      this.sectionDirtyCount.delete(key)
      this.sectionDirtyPendingArgs.delete(key)
      if (args) this.dispatchPendingDirty(args)
    }
  }

  private clearSectionDirtyWindows() {
    clearTimeout(this.sectionDirtyFlushTimer)
    this.sectionDirtyFlushTimer = undefined
    this.sectionDirtyDeadlines.clear()
  }

  private dispatchPendingDirty(args: { pos: Vec3; value: boolean; useChangeWorker: boolean; urgent?: boolean }) {
    this.lightCoordinator.withDirtyUrgency(!!args.urgent, () => {
      this._dispatchDirtyImmediate(args.pos, args.value, args.useChangeWorker)
    })
  }

  /** Dispatch dirty message to worker without throttle (original logic) */
  private _dispatchDirtyImmediate(pos: Vec3, value: boolean, useChangeWorker: boolean) {
    this.reactiveState.world.mesherWork = true
    const CHUNK_SIZE = 16
    const sectionHeight = this.getSectionHeight()
    const key = `${Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(pos.y / sectionHeight) * sectionHeight},${Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE}`

    this.renderUpdateEmitter.emit('dirty', pos, value)
    // Dispatch sections to workers based on position
    // This guarantees uniformity accross workers and that a given section
    // is always dispatched to the same worker
    const hash = this.getWorkerNumber(pos, useChangeWorker && (this.mesherLogger.active || this.worldRendererConfig.dedicatedChangeWorker))
    this.sectionsWaiting.set(key, (this.sectionsWaiting.get(key) ?? 0) + 1)
    if (sectionTrace.enabled) traceSection(key, { e: 'dirty', waiting: this.sectionsWaiting.get(key), worker: hash, value })
    this.sectionDirtyLightMeta ??= new Map()
    const { lightMeta, ownerVersions, traceIds } = this.lightCoordinator.describeDirty(pos, key)
    const dirtyMessage = {
      type: 'dirty' as const,
      x: pos.x,
      y: pos.y,
      z: pos.z,
      value,
      config: this.getMesherConfig(),
      ...(lightMeta?.lightPublicationVersion != null
        ? {
            lightPublicationVersion: lightMeta.lightPublicationVersion,
            worldGeneration: lightMeta.worldGeneration
          }
        : {}),
      ...ownerVersions,
      ...(value && this.worldRendererConfig.mesherUnchangedReplies
        ? {
            installedGeometryId: this.installedGeometryIds.get(key) ?? null,
            ...(this.forceGeometrySections.delete(key) ? { forceGeometry: true as const } : {})
          }
        : {}),
      ...(this.lightCoordinator.nextDirtyUrgent ? { urgent: true as const } : {}),
      ...(traceIds
        ? {
            clientLightRequestId: traceIds.requestId,
            clientLightEditSeq: traceIds.editSeq,
            clientLightSessionEpoch: traceIds.sessionEpoch
          }
        : {})
    }
    if (traceIds) {
      recordClientLightTrace({
        phase: 'mesherEnqueue',
        sectionKey: key,
        requestId: traceIds.requestId,
        editSeq: traceIds.editSeq,
        sessionEpoch: traceIds.sessionEpoch,
        lightVersion: lightMeta?.lightPublicationVersion,
        worldGeneration: lightMeta?.worldGeneration
      })
    }
    if (this.forceCallFromMesherReplayer) {
      this.workers[hash].postMessage(dirtyMessage)
    } else {
      this.toWorkerMessagesQueue[hash] ??= []
      this.toWorkerMessagesQueue[hash].push(dirtyMessage)
      this.dispatchMessages()
    }
  }

  dispatchMessages() {
    if (this.queueAwaited) return
    this.queueAwaited = true
    setTimeout(() => {
      // group messages and send as one
      for (const workerIndex in this.toWorkerMessagesQueue) {
        const worker = this.workers[Number(workerIndex)]
        const messages = this.toWorkerMessagesQueue[workerIndex]
        worker.postMessage(messages)
        if (!this.mesherLogger.active) continue
        for (const message of messages) {
          this.logWorkerWork(
            `-> ${workerIndex} dispatchMessages ${message.type} ${JSON.stringify({ x: message.x, y: message.y, z: message.z, value: message.value })}`
          )
        }
      }
      this.toWorkerMessagesQueue = {}
      this.queueAwaited = false
    })
  }

  // Listen for chunk rendering updates emitted if a worker finished a render and resolve if the number
  // of sections not rendered are 0
  async waitForChunksToRender() {
    return new Promise<void>((resolve, reject) => {
      if ([...this.sectionsWaiting].length === 0) {
        resolve()
        return
      }

      const updateHandler = () => {
        if (this.sectionsWaiting.size === 0) {
          this.renderUpdateEmitter.removeListener('update', updateHandler)
          resolve()
        }
      }
      this.renderUpdateEmitter.on('update', updateHandler)
    })
  }

  async waitForChunkToLoad(pos: Vec3) {
    return new Promise<void>((resolve, reject) => {
      const CHUNK_SIZE = 16
      const key = `${Math.floor(pos.x / CHUNK_SIZE) * CHUNK_SIZE},${Math.floor(pos.z / CHUNK_SIZE) * CHUNK_SIZE}`
      if (this.loadedChunks[key]) {
        resolve()
        return
      }
      const updateHandler = () => {
        if (this.loadedChunks[key]) {
          this.renderUpdateEmitter.removeListener('update', updateHandler)
          resolve()
        }
      }
      this.renderUpdateEmitter.on('update', updateHandler)
    })
  }

  destroy() {
    for (const unsub of this.valtioUnsubs) {
      unsub()
    }
    this.valtioUnsubs = []

    // Cancel all pending heightmap debounce timers
    for (const timer of this.heightmapDebounceTimers.values()) {
      clearTimeout(timer)
    }
    this.heightmapDebounceTimers.clear()

    // Cancel all pending geometry throttle timers
    this.clearSectionDirtyWindows()
    this.sectionDirtyCount.clear()
    this.sectionDirtyPendingArgs.clear()
    this.sectionDirtyLightMeta.clear()
    this.blockChangedSections.clear()
    this.installedGeometryIds.clear()
    this.forceGeometrySections.clear()
    this.recentBlockStates.clear()

    setClientLightTraceConfigListener(undefined)
    // Stop all workers
    for (const worker of this.workers) {
      worker.terminate()
    }
    this.workers = []
    this.lightCoordinator.terminate()

    // Stop and destroy sound system
    if (this.soundSystem) {
      this.soundSystem.destroy()
      this.soundSystem = undefined
    }

    this.active = false

    // Clear chunk and section tracking (previously handled by @worldCleanup decorator)
    this.loadedChunks = {}
    this.finishedChunks = {}
    this.finishedSections = {}
    this.sectionsWaiting.clear()
    this.rangeSkipped.clear()
    this.queuedChunks.clear()
    this.blockStateModelInfo.clear()

    this.renderUpdateEmitter.removeAllListeners()
    this.abortController.abort()
    removeAllStats()
  }
}

let singleFileWasmUrl: string | null | undefined

/**
 * Blob URL of a worker inlined in a single file build. The client inlines every worker script as
 * `<script id="<name>-worker-code">` (mesher.js -> mesher-worker-code) and the mesher wasm as a
 * base64 JSON string in `<script id="mesher-wasm">`; a blob worker cannot fetch the binary, so it
 * gets it as a `data:` URL in a global (see `getWasmMesherBinaryUrl`).
 */
const singleFileWorkerUrl = (workerName: string): string => {
  const name = workerName.replace(/^.*\//, '').replace(/\.js$/, '')
  let code = document.getElementById(`${name}-worker-code`)?.textContent
  // single file builds that inline only the legacy mesher: the meshers fall back to it (no wasm, no shader cubes)
  if (!code && name.startsWith('mesher')) code = document.getElementById('mesher-worker-code')?.textContent
  // any other worker (the light engine) fails on start, through the worker's error path, instead of running the mesher's code
  code ||= `throw new Error(${JSON.stringify(`${workerName} is not inlined in this single file build`)})`

  if (singleFileWasmUrl === undefined) {
    const inlined = document.getElementById('mesher-wasm')?.textContent
    singleFileWasmUrl = inlined ? `data:application/wasm;base64,${JSON.parse(inlined)}` : null
  }
  const prelude = singleFileWasmUrl ? `self.${WASM_MESHER_URL_GLOBAL} = ${JSON.stringify(singleFileWasmUrl)};\n` : ''
  return URL.createObjectURL(new Blob([prelude, code], { type: 'text/javascript' }))
}

export const initMesherWorker = (onGotMessage: (data: any) => void, workerName = 'mesher.js') => {
  // Node environment needs an absolute path, but browser needs the url of the file

  let worker: any
  if (process.env.SINGLE_FILE_BUILD) {
    worker = new Worker(singleFileWorkerUrl(workerName))
  } else {
    worker = new Worker(workerName)
  }

  worker.onmessage = ({ data }) => {
    onGotMessage(data)
  }
  if (worker.on)
    worker.on('message', data => {
      worker.onmessage({ data })
    })
  return worker
}

let mesherMcDataTintsMissingWarned = false

export const meshersSendMcData = (workers: Worker[], version: string, mcDataKeys = dynamicMcDataFiles, mcDataFull: IndexedData) => {
  const mcData: { version: IndexedData['version']; tints?: unknown; [key: string]: unknown } = {
    version: JSON.parse(JSON.stringify(mcDataFull.version)),
    ...getMesherVersionTables(mcDataFull)
  }
  for (const [finalKey, sourceKey] of Object.entries(mcDataKeys)) {
    mcData[finalKey] = mcDataFull[sourceKey]
  }
  if ('tints' in mcDataKeys && !mcData.tints && !mesherMcDataTintsMissingWarned) {
    mesherMcDataTintsMissingWarned = true
    console.warn(`[meshersSendMcData] mcData.tints missing for version ${version}; shader cubes will use legacy path in worker`)
  }

  for (const worker of workers) {
    worker.postMessage({ type: 'mcData', mcData })
  }
}

/** Wait for worker `mcDataApplied` after {@link meshersSendMcData}. */
export const meshersSendMcDataAwait = (
  workers: Worker[],
  version: string,
  mcDataKeys = dynamicMcDataFiles,
  mcDataFull: IndexedData,
  timeoutMs = 10_000
): Promise<void> => {
  return Promise.all(
    workers.map(
      worker =>
        new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            worker.removeEventListener('message', handler as EventListener)
            reject(new Error(`mcData transfer timeout (${timeoutMs}ms)`))
          }, timeoutMs)
          const handler = ({ data }: MessageEvent) => {
            if (data?.type === 'mcDataApplied') {
              clearTimeout(timeout)
              worker.removeEventListener('message', handler as EventListener)
              resolve()
            }
          }
          worker.addEventListener('message', handler as EventListener)
          meshersSendMcData([worker], version, mcDataKeys, mcDataFull)
        })
    )
  ).then(() => undefined)
}
