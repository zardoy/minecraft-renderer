/* eslint-disable guard-for-in */
import { EventEmitter } from 'events'
import { Vec3 } from 'vec3'
import TypedEmitter from 'typed-emitter'
import { subscribeKey } from 'valtio/utils'
import { proxy, subscribe } from 'valtio'
import type { IndexedData } from 'minecraft-data'
import type { ResourcesManagerTransferred } from '../resourcesManager/resourcesManager'
import { DisplayWorldOptions, GraphicsInitOptions, RendererReactiveState, SoundSystem, UpdateCameraOptions } from '../graphicsBackend/types'
import {
  CustomBlockModels,
  BlockStateModelInfo,
  getBlockAssetsCacheKey,
  MesherConfig,
  SECTION_HEIGHT,
  type MesherGeometryOutput
} from '../mesher-shared/shared'
import { getPlayerStateUtils } from '../graphicsBackend/playerState'
import type { WorldRendererConfig } from '../graphicsBackend/config'
import type { PlayerStateReactive } from '../playerState/playerState'
import type { WorldView, WorldViewWorker, LoadChunkData, WorldViewRequest } from '../worldView'
import { getCameraCollisionSolidityTable, isStateIdSolidForCameraCollision } from '../three/cameraCollisionSolidity'
import { THIRD_PERSON_DISTANCE } from '../three/thirdPersonCamera'
import { resolveLightingMode, type LightingDebugInfo } from '../lighting/lightingDebugInfo'
import { getBlockTraits } from '../mesher-shared/blockTraits'
import { calculatedLightBlockReason, worldLightOptions } from '../world-mesher/lightOptions'
import type { WorldOptions } from '../world-mesher/messages'
import { meshSignature } from '../world-mesher/meshSignature'
import type { SectionResult } from '../world-mesher/sectionResults'
import { WorldClient } from '../world-mesher/worldClient'
import { bindAbortableEmitterListener, bindAbortableListener } from './bindAbortableListener'
import { dynamicMcDataFiles } from './buildSharedConfig.mjs'
import { startWorker } from './inlinedWorkers'
import { getMesherVersionTables } from './mesherMcDataSupply'
import { chunkPos } from './simpleUtils'
import { calculateSkyLightSimple } from './skyLight'
import { generateSpiralMatrix } from './spiral'
import { addNewStat, MC_RENDERER_DEBUG_OVERLAY_CLASS, removeAllStats, updatePanesVisibility, updateStatText } from './ui/newStats'
import { setSkinsConfig } from './utils/skins'

type PlayerStateUtils = ReturnType<typeof getPlayerStateUtils>

/** Settings that are part of every mesh: when one changes, everything is meshed again. */
const MESHER_CONFIG_KEYS = [
  'enableLighting',
  'smoothLighting',
  'shadingTheme',
  'cardinalLight',
  'debugModelVariant',
  'clipWorldBelowY',
  'extraBlockRenderers',
  'shaderCubeBlocks'
] as const
/** Settings the world worker was started with: when one changes, the chunks have to go through it again. */
const WORLD_CONFIG_KEYS = ['enableLighting', 'enableClientLight', 'trustColumnLight', 'clipWorldBelowY'] as const

const blockColumnKey = (x: number, z: number) => `${Math.floor(x / 16) * 16},${Math.floor(z / 16) * 16}`

/**
 * What both renderers share: the connection to the world (`WorldView`), the workers that turn it into geometry (`WorldClient`), and which
 * chunks and sections are shown. A renderer only puts finished sections on the screen (`showSection`) and draws.
 *
 * Keys: chunks are "x,z" and sections "x,y,z", in blocks.
 */
export abstract class WorldRendererCommon {
  worldReadyResolvers = Promise.withResolvers<void>()
  worldReadyPromise = this.worldReadyResolvers.promise
  timeOfTheDay = 0
  worldSizeParams = { minY: 0, worldHeight: 256 }
  /** All heights (world Y) sections were shown at. Chunks of a dimension that was higher may still be there when the new one starts. */
  protected readonly shownRange = { minY: 0, maxY: 256 }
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
  /** Has the world's blocks and light in a worker and turns them into geometry. */
  readonly mesher = new WorldClient({
    createWorker: startWorker,
    isLoaded: (sx, sz) => !!this.loadedChunks[`${sx * 16},${sz * 16}`],
    show: results => this.showSections(results),
    onHeightmap: (cx, cz, heightmap) => {
      this.reactiveState.world.heightmaps[`${cx},${cz}`] = heightmap
    },
    onModelInfo: info => {
      for (const [cacheKey, modelInfo] of Object.entries(info)) this.blockStateModelInfo.set(cacheKey, modelInfo)
    },
    onStats: ({ waiting, running }) => {
      this.reactiveState.world.mesherWork = waiting > 0 || running > 0
    },
    onLand: (cx, cz, cells) => this.showLand?.(cx, cz, cells),
    onLandOutdated: () => this.landOutdated?.(),
    onUnknownLand: chunks => this.askForLand(chunks),
    reloadChunks: () => void this.requestLoadedChunksReload()
  })

  /** Chunks the workers have, they may still be processing them. */
  loadedChunks = {} as Record<string, boolean>
  /** Chunks that are completely on the screen. */
  finishedChunks = {} as Record<string, boolean>
  /** Sections that are on the screen, those without anything to draw included. */
  finishedSections = {} as Record<string, boolean>
  /** What happened before the workers were started. */
  private beforeInit: Array<() => void> = []
  /** Those of them that have a mesh, for debugging. */
  private readonly meshedSections = new Set<string>()
  /** With `debugMeshSignatures`: checksum of the mesh each section shows. */
  readonly shownSignatures = new Map<string, string>()

  renderUpdateEmitter = new EventEmitter() as unknown as TypedEmitter<{
    update(): void
    chunkFinished(key: string): void
  }>
  viewerChunkPosition?: Vec3
  private viewerSection = ''
  initialChunkLoadWasStartedIn: number | undefined
  viewDistance = -1
  onRenderDistanceChanged?: (viewDistance: number) => void
  chunksLength = 0
  allChunksFinished = false

  private shownSinceStats = 0
  geometryReceiveCountPerSec = 0
  /** Time the renderer spent on putting sections on the screen (`getSectionsDebugState`). */
  showTimeMs = 0
  allLoadedIn: undefined | number
  onWorldSwitched = [] as Array<() => void>
  renderTimeMax = 0
  renderTimeAvg = 0
  renderTimeAvgCount = 0
  private lastChunkDistance = 0

  /** By chunk, then by block "x,y,z". */
  protocolCustomBlocks = new Map<string, CustomBlockModels>()
  blockStateModelInfo = new Map<string, BlockStateModelInfo>()
  private setupTimer?: ReturnType<typeof setTimeout>
  private readonly cameraSolidity: Uint8Array

  soundSystem: SoundSystem | undefined

  abstract changeBackgroundColor(color: [number, number, number]): void
  abstract changeCardinalLight(cardinalLight: string): void

  /** Full blocks through the instanced cube shader (config + what the GPU can do). */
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

  abortController = new AbortController()
  protected valtioUnsubs: Array<() => void> = []
  lastRendered = 0
  renderingActive = true
  currentRenderedFrames = 0
  fpsAverage = 0
  lastFps = 0
  fpsWorst = undefined as number | undefined
  fpsSamples = 0
  backendInfoReport = '-'
  chunksFullInfo = '-'

  get version() {
    return this.displayOptions.version
  }

  get displayAdvancedStats() {
    return (this.initOptions.config.statsVisible ?? 0) > 1
  }

  // for the client's benchmark
  get workersProcessAverageTime() {
    return this.mesher.jobTime.average
  }

  get workersProcessAverageTimeCount() {
    return this.mesher.jobTime.count
  }

  get maxWorkersProcessTime() {
    return this.mesher.jobTime.max
  }

  constructor(
    public readonly resourcesManager: ResourcesManagerTransferred,
    public displayOptions: DisplayWorldOptions,
    public initOptions: GraphicsInitOptions
  ) {
    this.cameraSolidity = getCameraCollisionSolidityTable(this.displayOptions.version)
    this.worldRendererConfig = displayOptions.inWorldRenderingConfig
    this.playerStateReactive = displayOptions.playerStateReactive!
    this.playerStateUtils = getPlayerStateUtils(this.playerStateReactive)
    this.reactiveState = displayOptions.rendererState!
    this.renderUpdateEmitter.on('update', () => {
      const loadedChunks = Object.keys(this.finishedChunks).length
      updateStatText('loaded-chunks', `${loadedChunks}/${this.chunksLength} chunks (${this.lastChunkDistance}/${this.viewDistance})`)
    })

    addNewStat('downloaded-chunks', 100, 140, 20, { className: MC_RENDERER_DEBUG_OVERLAY_CLASS })

    this.connect(this.displayOptions.worldView as any)

    const chunksUpdateInterval = setInterval(() => {
      this.geometryReceiveCountPerSec = this.shownSinceStats * 2
      this.shownSinceStats = 0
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

  async init() {
    if (this.active) throw new Error('WorldRendererCommon is already initialized')

    // the scripts of the workers are part of the page in single file builds
    if (typeof document !== 'undefined' && document?.readyState === 'loading') {
      await new Promise(resolve => {
        document.addEventListener('DOMContentLoaded', resolve)
      })
    }
    if (this.abortController.signal.aborted) return
    this.active = true
    this.mesher.setWorkerCount(this.worldRendererConfig.mesherWorkers)
    if (this.resourcesManager.currentResources?.allReady) await this.updateAssetsData()

    const onAssetsTexturesUpdated = async () => {
      if (!this.active) return
      await this.updateAssetsData()
    }
    bindAbortableEmitterListener(this.resourcesManager, 'assetsTexturesUpdated', onAssetsTexturesUpdated, this.abortController.signal)

    this.watchReactivePlayerState()
    this.watchReactiveConfig()
    for (const happened of this.beforeInit.splice(0)) happened()
    this.worldReadyResolvers.resolve()
  }

  /** The world does not wait for the renderer: what comes before `init` is done is kept, in order. */
  private onceActive(action: () => void) {
    if (this.active && this.beforeInit.length === 0) action()
    else this.beforeInit.push(action)
  }

  updateCustomBlock(chunkKey: string, blockPos: string, model: string) {
    const models = { ...this.protocolCustomBlocks.get(chunkKey), [blockPos]: model }
    this.protocolCustomBlocks.set(chunkKey, models)
    this.onceActive(() => {
      if (!this.loadedChunks[chunkKey]) return
      const [x, y, z] = blockPos.split(',').map(Number) as [number, number, number]
      this.mesher.setCustomModels(x >> 4, z >> 4, y >> 4, models)
    })
  }

  async getBlockInfo(blockPos: { x: number; y: number; z: number }, stateId: number) {
    const customBlockName = this.protocolCustomBlocks.get(blockColumnKey(blockPos.x, blockPos.z))?.[`${blockPos.x},${blockPos.y},${blockPos.z}`]
    const modelInfo = this.blockStateModelInfo.get(getBlockAssetsCacheKey(stateId, customBlockName))
    return {
      customBlockName,
      modelInfo
    }
  }

  /** Lighting mode and the light at a world position, for the F3 debug overlay (see `formatLightingLine`). */
  getLightingDebugInfo(x: number, y: number, z: number): LightingDebugInfo {
    const { stats, options, failure, watched } = this.mesher
    const light = watched.getLight(Math.floor(x), Math.floor(y), Math.floor(z))
    return {
      mode: resolveLightingMode(this.worldRendererConfig.enableLighting, !!options?.light.tables && failure === undefined),
      block: light === undefined ? undefined : light & 15,
      sky: light === undefined ? undefined : light >> 4,
      clientEngineUnavailableReason: failure ?? calculatedLightBlockReason(this.version, this.worldRendererConfig),
      chunks: stats && { fromServer: stats.litByServer, calculated: stats.calculated, waitedInVain: stats.lightGaveUp }
    }
  }

  /**
   * Light for what is not part of a section, like entities: block light in the low half, sky light in the high half. Above and below the
   * world it is that of the open sky. Unknown for a moment where nothing was read before.
   */
  readonly lightAt = (x: number, y: number, z: number): number | undefined => {
    const { minY, worldHeight } = this.worldSizeParams
    if (y < minY || y >= minY + worldHeight) return this.mesher.options?.light.hasSkyLight === false ? 0 : 0xf0
    return this.mesher.watched.getLight(x, y, z)
  }

  /**
   * Every frame, in first person too: the blocks that can stop the third-person camera are known before the player changes the view or runs
   * into the next section.
   */
  protected keepBlocksAroundCamera({ x, y, z }: { x: number; y: number; z: number }) {
    const { minY, worldHeight } = this.worldSizeParams
    // smaller than a section: its corners are in all sections it touches
    const reach = THIRD_PERSON_DISTANCE + 1
    for (const by of [Math.floor(y - reach), Math.floor(y + reach)]) {
      if (by < minY || by >= minY + worldHeight) continue
      for (const bx of [Math.floor(x - reach), Math.floor(x + reach)]) {
        for (const bz of [Math.floor(z - reach), Math.floor(z + reach)]) this.mesher.watched.getBlockState(bx, by, bz)
      }
    }
  }

  /** Whether a block stops the third-person camera. One that is not known yet does not: the camera would jump into the player's head. */
  readonly isSolidForCamera = (x: number, y: number, z: number): boolean => {
    const { minY, worldHeight } = this.worldSizeParams
    if (y < minY || y >= minY + worldHeight || !this.loadedChunks[blockColumnKey(x, z)]) return false
    const state = this.mesher.watched.getBlockState(x, y, z)
    return state !== undefined && isStateIdSolidForCameraCollision(state, this.cameraSolidity)
  }

  private async requestLoadedChunksReload() {
    try {
      await this.askWorldView({ type: 'reloadLoadedChunks' })
    } catch (err) {
      console.error('[renderer] could not load the chunks again:', err)
    }
  }

  /** The world view is on the page; the renderer may be in a worker, where it only has a `WorldViewWorker`. */
  private async askWorldView(request: WorldViewRequest) {
    const worldView = this.displayOptions.worldView as WorldViewWorker | WorldView
    if ('handleRequest' in worldView) await worldView.handleRequest(request)
    else self.postMessage(request)
  }

  /** What is on the signs, heads and banners at these positions ("x,y,z"): comes to `showBlockEntityData`. */
  requestBlockEntities(positions: string[]) {
    this.askWorldView({ type: 'blockEntities', positions }).catch(err => {
      console.error('[renderer] could not get the data of signs, heads and banners:', err)
    })
  }

  protected showBlockEntityData?(data: Record<string, unknown>): void

  /** Chunks the world view is asked about that it has not answered yet: the world generator is working on them. */
  protected landInGenerator = 0

  private askForLand(chunks: Int32Array) {
    this.landInGenerator += chunks.length / 2
    void this.askWorldView({ type: 'land', chunks })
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
      }),
      this.onReactivePlayerStateUpdated('cardinalLight', value => {
        this.changeCardinalLight(value)
      }),
      this.onReactivePlayerStateUpdated('lightingDisabled', () => this.checkWorldOptions(), false)
    )
  }

  watchReactiveConfig() {
    this.valtioUnsubs.push(
      this.onReactiveConfigUpdated('fetchPlayerSkins', value => {
        setSkinsConfig({ apiEnabled: value })
      }),
      this.onReactiveConfigUpdated('mesherWorkers', count => this.mesher.setWorkerCount(count), false)
    )
    for (const key of MESHER_CONFIG_KEYS) this.valtioUnsubs.push(this.onReactiveConfigUpdated(key, () => this.planSetup(), false))
    for (const key of WORLD_CONFIG_KEYS) this.valtioUnsubs.push(this.onReactiveConfigUpdated(key, () => this.checkWorldOptions(), false))
  }

  // ── the world the workers have ──

  private worldOptions(): Omit<WorldOptions, 'id'> {
    const { minY, worldHeight } = this.worldSizeParams
    return {
      minY,
      height: worldHeight,
      lowestSection: this.worldMinYRender >> 4,
      light: worldLightOptions(this.version, this.worldRendererConfig, !this.playerStateReactive.lightingDisabled),
      blockTraits: getBlockTraits(this.version)
    }
  }

  /** Starts the world anew when it has another size or light than the running one. The chunks that are there have to come again. */
  private checkWorldOptions() {
    const running = this.mesher.options
    if (!running) return // starts with the first chunk
    if (!this.startWorldIfNeeded()) return
    // what is clipped off now does not come again
    for (const key of Object.keys(this.finishedSections)) {
      if (Number(key.split(',')[1]) >= this.worldMinYRender) continue
      this.showSection(key, undefined)
      delete this.finishedSections[key]
    }
    if (Object.keys(this.loadedChunks).length > 0) void this.requestLoadedChunksReload()
  }

  private startWorldIfNeeded(): boolean {
    const running = this.mesher.options
    const { minY, worldHeight } = this.worldSizeParams
    const options = this.worldOptions()
    const isSame =
      running?.minY === minY &&
      running.height === worldHeight &&
      running.lowestSection === options.lowestSection &&
      running.light.hasSkyLight === options.light.hasSkyLight &&
      running.light.useServerLight === options.light.useServerLight &&
      !!running.light.tables === !!options.light.tables
    if (!isSame) this.mesher.startWorld(options)
    return !isSame
  }

  // ── what the workers have done ──

  /** Puts a finished section on the screen. `geometry` is missing when there is nothing to draw in it. */
  abstract showSection(key: string, geometry: MesherGeometryOutput | undefined): void

  /** What a chunk looks like from far away (`farLandCells.ts`), for renderers that draw land beyond the render distance. */
  showLand?(cx: number, cz: number, cells: Uint32Array): void

  /** What was given to `showLand` has the wrong colours now. */
  protected landOutdated?(): void

  /** Average colour of every tile of the blocks atlas, for `showLand`. Undefined while no land is drawn. */
  protected getTileColors?(): Uint8Array | undefined

  /** All of them go on the screen in the same frame. */
  private showSections(results: SectionResult[]) {
    const start = performance.now()
    const chunks = new Set<string>()
    for (const { sx, sy, sz, geometry } of results) {
      const key = `${sx * 16},${sy * 16},${sz * 16}`
      if (geometry !== 'failed') {
        this.showSection(key, geometry)
        if (geometry) this.meshedSections.add(key)
        else this.meshedSections.delete(key)
        if (this.worldRendererConfig.debugMeshSignatures) this.shownSignatures.set(key, meshSignature(geometry))
      }
      this.finishedSections[key] = true
      chunks.add(`${sx * 16},${sz * 16}`)
    }
    this.showTimeMs += performance.now() - start
    this.shownSinceStats += results.length
    for (const chunkKey of chunks) {
      if (!this.finishedChunks[chunkKey]) this.finishChunkIfComplete(chunkKey)
    }
    this.renderUpdateEmitter.emit('update')
  }

  private finishChunkIfComplete(chunkKey: string) {
    const [x, z] = chunkKey.split(',').map(Number) as [number, number]
    for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += SECTION_HEIGHT) {
      if (!this.finishedSections[`${x},${y},${z}`]) return
    }
    this.lastChunkDistance = Math.max(...this.getDistance(new Vec3(x, 0, z)))
    this.finishChunkLoad(x, z)
  }

  private finishChunkLoad(x: number, z: number) {
    this.finishedChunks[`${x},${z}`] = true
    this.reactiveState.world.chunksLoaded[`${x >> 4},${z >> 4}`] = true
    this.renderUpdateEmitter.emit('chunkFinished', `${x},${z}`)
    this.checkAllFinished()
  }

  checkAllFinished() {
    // todo check exact surrounding chunks
    if (Object.keys(this.finishedChunks).length >= this.chunksLength) {
      this.allChunksLoaded?.()
      this.allChunksFinished = true
      this.allLoadedIn ??= Date.now() - this.initialChunkLoadWasStartedIn!
    }
    this.updateChunksStats()
  }

  changeHandSwingingState(isAnimationPlaying: boolean, isLeftHand: boolean): void {}

  abstract updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void

  abstract render(): void

  /**
   * Optionally update data that are depedendent on the viewer position
   */
  updatePosDataChunk?(key: string): void

  allChunksLoaded?(): void

  timeUpdated?(newTime: number): void

  moonPhaseUpdated?(phase: number): void

  biomeUpdated?(biome: any): void

  biomeReset?(): void

  updateViewerPosition(pos: Vec3) {
    const before = this.viewerChunkPosition
    this.viewerChunkPosition = pos
    for (const [key, value] of Object.entries(this.loadedChunks)) {
      if (!value) continue
      this.updatePosDataChunk?.(key)
    }
    this.sendCamera()
    if (!before || Math.floor(before.x / 16) !== Math.floor(pos.x / 16) || Math.floor(before.z / 16) !== Math.floor(pos.z / 16)) {
      this.onViewerChunkPositionChanged()
    }
  }

  /** What is near is meshed first, and nothing beyond the render distance. */
  private sendCamera() {
    const pos = this.viewerChunkPosition
    if (!pos || this.viewDistance === -1) return
    const section = `${Math.floor(pos.x / 16)},${Math.floor(pos.y / 16)},${Math.floor(pos.z / 16)},${this.viewDistance}`
    if (section === this.viewerSection) return
    this.viewerSection = section
    this.mesher.setCamera(pos.x, pos.y, pos.z, this.viewDistance)
  }

  /**
   * Fired only when the viewer crosses a chunk-grid boundary.
   * Three subclass overrides this to refresh the near-first reveal gate.
   */
  protected onViewerChunkPositionChanged(): void {
    // overridden by WorldRendererThree
  }

  getDistance(posAbsolute: Vec3) {
    const [botX, botZ] = chunkPos(this.viewerChunkPosition!)
    const dx = Math.abs(botX - Math.floor(posAbsolute.x / 16))
    const dz = Math.abs(botZ - Math.floor(posAbsolute.z / 16))
    return [dx, dz] as [number, number]
  }

  abstract updateShowChunksBorder(value: boolean): void

  getMesherConfig(): MesherConfig {
    return {
      version: this.version,
      enableLighting: this.worldRendererConfig.enableLighting,
      smoothLighting: this.worldRendererConfig.smoothLighting,
      shadingTheme: this.worldRendererConfig.shadingTheme,
      cardinalLight: this.worldRendererConfig.cardinalLight,
      debugModelVariant: this.worldRendererConfig.debugModelVariant,
      clipWorldBelowY: this.worldRendererConfig.clipWorldBelowY,
      disableBlockEntityTextures: !this.worldRendererConfig.extraBlockRenderers,
      worldMinY: this.worldMinYRender,
      worldMaxY: this.worldMaxYRender,
      shaderCubeBlocks: this.isShaderCubeBlocksEnabled(),
      shaderCubeCutout: this.isShaderCubeCutoutEnabled()
    }
  }

  /** Several settings often change together. */
  protected planSetup() {
    if (!this.active || !this.resourcesManager.currentResources?.allReady) return
    this.setupTimer ??= setTimeout(() => this.sendSetup(), 0)
  }

  /** Models and settings for the mesh workers, everything is meshed (again) with them. */
  private sendSetup() {
    clearTimeout(this.setupTimer)
    this.setupTimer = undefined
    const { mcData, blockstatesModels, blocksAtlasJson } = this.resourcesManager.currentResources
    this.mesher.setSetup({
      version: this.version,
      mcData: mcDataForWorkers(this.version, dynamicMcDataFiles, mcData),
      blockstatesModels,
      blocksAtlas: { latest: blocksAtlasJson },
      config: this.getMesherConfig(),
      tileColors: this.getTileColors?.()
    })
  }

  /** The textures and models are there, or there are new ones. */
  async updateAssetsData() {
    this.sendSetup()
    console.log('textures loaded')
  }

  getSectionHeight() {
    return SECTION_HEIGHT
  }

  get worldMinYRender() {
    return Math.floor(Math.max(this.worldSizeParams.minY, this.worldRendererConfig.clipWorldBelowY ?? -Infinity) / SECTION_HEIGHT) * SECTION_HEIGHT
  }

  /** Exclusive top of the rendered section grid (world Y, not a height). */
  get worldMaxYRender() {
    return this.worldSizeParams.minY + this.worldSizeParams.worldHeight
  }

  updateChunksStats() {
    const { nonReactiveState } = this.displayOptions
    const loaded = Object.keys(this.loadedChunks).length
    const finished = Object.keys(this.finishedChunks).length
    nonReactiveState.world.chunksLoadedCount = finished
    nonReactiveState.world.chunksTotalNumber = this.chunksLength
    this.reactiveState.world.allChunksLoaded = this.allChunksFinished

    const { stats, queued, workerCount, jobTime, failure } = this.mesher
    let text = `Q: ${(stats?.waiting ?? 0) + (stats?.running ?? 0)}+${queued} ${loaded}/${finished}/${this.chunksLength} chunks (${workerCount}:${jobTime.average.toFixed(1)}ms/${this.geometryReceiveCountPerSec}ss/${this.allLoadedIn === undefined ? '-' : (this.allLoadedIn / 1000).toFixed(1)}s)`
    if (failure) text += ` FAILED: ${failure.split('\n')[0]}`
    this.chunksFullInfo = text
    nonReactiveState.world.chunksFullInfo = text
    updateStatText('downloaded-chunks', text)
  }

  /** Everything is meshed again, for checking that the screen shows what the world is (compare `shownSignatures` before and after). */
  remeshAll(): number {
    this.mesher.meshAllAgain()
    return Object.keys(this.finishedSections).length
  }

  getSectionsDebugState() {
    const { stats, jobTime, queued, failure, options } = this.mesher
    return {
      finished: Object.keys(this.finishedSections),
      meshed: [...this.meshedSections],
      signatures: Object.fromEntries(this.shownSignatures),
      showTimeMs: Math.round(this.showTimeMs),
      stats,
      jobTime: { ...jobTime },
      queued,
      failure,
      light: options && { ...options.light, tables: !!options.light.tables }
    }
  }

  /** A new chunk, or one that is there already with other blocks or light. */
  addColumn({ x, z, chunk, worldConfig }: LoadChunkData) {
    const { minY, worldHeight } = worldConfig
    this.worldSizeParams = { minY, worldHeight }
    this.shownRange.minY = Math.min(this.shownRange.minY, minY)
    this.shownRange.maxY = Math.max(this.shownRange.maxY, minY + worldHeight)
    // a dimension with another height or sky: the chunks of the last one are unloaded by now, or they come again
    if (this.startWorldIfNeeded() && Object.keys(this.loadedChunks).length > 0) void this.requestLoadedChunksReload()
    this.initialChunkLoadWasStartedIn ??= Date.now()
    this.loadedChunks[`${x},${z}`] = true
    this.mesher.loadColumn(x >> 4, z >> 4, chunk, this.protocolCustomBlocks.get(`${x},${z}`))
    this.updateChunksStats()
  }

  /** There is no data for this chunk and there will not be any (playground). */
  markAsLoaded(x: number, z: number) {
    this.loadedChunks[`${x},${z}`] = true
    this.finishChunkLoad(x, z)
  }

  removeColumn(x: number, z: number) {
    const chunkKey = `${x},${z}`
    delete this.loadedChunks[chunkKey]
    delete this.finishedChunks[chunkKey]
    this.mesher.unloadColumn(x >> 4, z >> 4)
    for (let y = this.shownRange.minY; y < this.shownRange.maxY; y += SECTION_HEIGHT) {
      delete this.finishedSections[`${x},${y},${z}`]
      this.meshedSections.delete(`${x},${y},${z}`)
      this.shownSignatures.delete(`${x},${y},${z}`)
    }
    delete this.reactiveState.world.heightmaps[`${x >> 4},${z >> 4}`]
    delete this.reactiveState.world.chunksLoaded[`${x >> 4},${z >> 4}`]

    const finished = Object.keys(this.finishedChunks).length
    this.allChunksFinished = finished === this.chunksLength
    if (finished === 0) {
      this.allLoadedIn = undefined
      this.initialChunkLoadWasStartedIn = undefined
    }
    this.updateChunksStats()
  }

  updateEntity(e: any, isUpdate = false) {}

  abstract updatePlayerEntity?(e: any): void

  connect(worldView: WorldViewWorker) {
    const signal = this.abortController.signal
    const on = <K extends Parameters<typeof worldView.on>[0]>(event: K, listener: Parameters<typeof worldView.on<K>>[1]) =>
      bindAbortableListener(worldView, event, listener as any, signal)

    on('entity', e => this.updateEntity(e, false))
    on('entityMoved', e => this.updateEntity(e, true))
    on('playerEntity', e => this.updatePlayerEntity?.(e))

    on('loadChunk', data => this.onceActive(() => this.addColumn(data)))
    on('unloadChunk', ({ x, z }) => this.onceActive(() => this.removeColumn(x, z)))
    on('blockUpdate', ({ pos, stateId }) => this.onceActive(() => this.mesher.setBlock(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z), stateId)))
    on('markAsLoaded', ({ x, z }) => this.onceActive(() => this.markAsLoaded(x, z)))
    // todo remove and use other architecture instead so data flow is clear
    on('blockEntities', data => this.showBlockEntityData?.(data))

    on('farChunk', ({ x, z, chunk, worldConfig: { minY, worldHeight } }) => {
      // of the next dimension already, whose world starts with its first real chunk: it is asked for again then
      if (minY !== this.worldSizeParams.minY || worldHeight !== this.worldSizeParams.worldHeight) return
      this.mesher.addFarColumn(x >> 4, z >> 4, chunk)
    })
    on('generatedLand', ({ requested, land }) => {
      this.landInGenerator = Math.max(this.landInGenerator - requested, 0)
      if (land) this.mesher.addGeneratedLand(land)
    })

    on('chunkPosUpdate', ({ pos }) => this.updateViewerPosition(pos))
    on('renderDistance', d => {
      this.viewDistance = d
      this.chunksLength = d === 0 ? 1 : generateSpiralMatrix(d).length
      this.allChunksFinished = Object.keys(this.finishedChunks).length === this.chunksLength
      this.sendCamera()
      this.onRenderDistanceChanged?.(d)
    })

    on('end', () => this.worldStop?.())
    // Not the moment to forget the chunks: the first ones of the new world may be here already, the old ones are unloaded one by one.
    on('onWorldSwitch', () => {
      this.protocolCustomBlocks.clear()
      this.landInGenerator = 0
      // The world worker would take the next world for the same one if it has the same size and light, and show the land of the last one
      // far away. With chunks left it is the same world (a respawn).
      if (this.mesher.options && Object.keys(this.loadedChunks).length === 0) this.mesher.startWorld(this.worldOptions())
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
    })

    on('time', timeOfDay => {
      if (!this.worldRendererConfig.dayCycle) return
      this.timeUpdated?.(timeOfDay)
      this.timeOfTheDay = timeOfDay
    })
    on('moonPhase', phase => this.moonPhaseUpdated?.(phase))
    on('biomeUpdate', ({ biome }) => this.biomeUpdated?.(biome))
    on('biomeReset', () => this.biomeReset?.())
  }

  abstract worldStop?()

  /** Resolves when all chunks that were given to the renderer until now are on the screen. */
  async waitForChunksToRender() {
    await this.worldReadyPromise
    const isWaiting = () =>
      Object.keys(this.loadedChunks).some(key => {
        const [x, z] = key.split(',').map(Number) as [number, number]
        return !this.finishedChunks[key] && Math.max(...this.getDistance(new Vec3(x, 0, z))) <= this.viewDistance
      })
    await this.waitForUpdate(() => !isWaiting())
  }

  private async waitForUpdate(isDone: () => boolean) {
    if (isDone()) return
    await new Promise<void>(resolve => {
      const updateHandler = () => {
        if (!isDone()) return
        this.renderUpdateEmitter.removeListener('update', updateHandler)
        resolve()
      }
      this.renderUpdateEmitter.on('update', updateHandler)
    })
  }

  destroy() {
    for (const unsub of this.valtioUnsubs) {
      unsub()
    }
    this.valtioUnsubs = []

    clearTimeout(this.setupTimer)
    this.beforeInit = []
    this.mesher.destroy()

    // Stop and destroy sound system
    if (this.soundSystem) {
      this.soundSystem.destroy()
      this.soundSystem = undefined
    }

    this.active = false

    this.loadedChunks = {}
    this.finishedChunks = {}
    this.finishedSections = {}
    this.meshedSections.clear()
    this.shownSignatures.clear()
    this.blockStateModelInfo.clear()

    this.renderUpdateEmitter.removeAllListeners()
    this.abortController.abort()
    removeAllStats()
  }
}

let mcDataTintsMissingWarned = false

/** What a worker needs of the block data of this version. It has no data of its own. */
const mcDataForWorkers = (version: string, mcDataKeys: Record<string, string>, mcDataFull: IndexedData) => {
  const mcData: { version: IndexedData['version']; tints?: unknown; [key: string]: unknown } = {
    version: JSON.parse(JSON.stringify(mcDataFull.version)),
    ...getMesherVersionTables(mcDataFull)
  }
  for (const [finalKey, sourceKey] of Object.entries(mcDataKeys)) {
    mcData[finalKey] = mcDataFull[sourceKey]
  }
  if ('tints' in mcDataKeys && !mcData.tints && !mcDataTintsMissingWarned) {
    mcDataTintsMissingWarned = true
    console.warn(`[renderer] mcData.tints missing for version ${version}: grass, leaves and water have no colour`)
  }
  return mcData
}

/** Gives a render worker its block data and waits until it has it. */
export const sendMcDataToRenderWorker = async (
  worker: Worker,
  version: string,
  mcDataKeys: Record<string, string>,
  mcDataFull: IndexedData,
  timeoutMs = 10_000
): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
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
    worker.postMessage({ type: 'mcData', mcData: mcDataForWorkers(version, mcDataKeys, mcDataFull) })
  })
}
