import { clearUnusedItemGeometries } from './itemMesh'
import * as THREE from 'three'
import { Vec3 } from 'vec3'
import nbt from 'prismarine-nbt'
import * as tweenJs from '@tweenjs/tween.js'
import { Biome } from 'minecraft-data'
import { DisplayWorldOptions, GraphicsInitOptions } from '../graphicsBackend/types'
import { AnimatedBlockTextures, createAnimatedBlockTextures } from './blockAnimations'
import { BlockEffects } from './blockEffects'
import { needsBlockEmission, POST_EFFECTS_OFF, PostProcessing, type PostEffectSettings, type PostFrameInfo } from './postProcessing'
import { sunDirectionFromTime, sunShadowStrength } from './sunShadowMath'
import { rawLightAtEyes } from './vignetteMath'
import { sectionPos } from '../lib/simpleUtils'
import { WorldRendererCommon } from '../lib/worldrendererCommon'
import { noteInstalledSignature, sectionTrace } from '../lib/sectionTrace'
import { calculateSkyLightSimple } from '../lib/skyLight'
import { addNewStat, MC_RENDERER_DEBUG_OVERLAY_CLASS } from '../lib/ui/newStats'
import { MesherGeometryOutput } from '../mesher-shared/shared'
import { ItemSpecificContextProperties } from '../playerState/types'
import { setBlockPosition } from '../mesher-shared/standaloneRenderer'
import { getMyHand } from './hand'
import { createHoldingBlock } from './holdingBlockFactory'
import type { IHoldingBlock } from './holdingBlockTypes'
import { getMesh } from './entity/EntityMesh'
import { resolveEntityHeadPose } from './entity/entityHeadPose'
import { armorModel } from './entity/armorModels'
import { disposeObject, loadThreeJsTextureFromBitmap } from './threeJsUtils'
import { CursorBlock } from './world/cursorBlock'
import { getItemUv } from './appShared'
import { Entities } from './entities'
import {
  getCameraMovementTweenDurationMs,
  shouldRestartCameraPositionTween,
  type CameraMovementMode,
  type UpdateCameraOptions
} from './entity/interpolationPolicy'
import { ThreeJsSound } from './threeJsSound'
import { CameraShake } from './cameraShake'
import { ThreeJsMedia } from './threeJsMedia'
import { Fountain } from './threeJsParticles'
import { WaypointsRenderer } from './waypoints'
import { FireworksRenderer } from './fireworksRenderer'
import { CinimaticScriptRunner, CinimaticScript } from './cinimaticScript'
import { DEFAULT_TEMPERATURE, SkyboxRenderer } from './skyboxRenderer'
import { FireworksManager } from './fireworks'
import { SceneOrigin } from './sceneOrigin'
import { downloadWorldGeometry } from './worldGeometryExport'
import { ChunkMeshManager } from './chunkMeshManager'
import { selectReadySectionFlushes } from '../lighting/versioning/pendingSectionFlush'
import { isClientLightTraceEnabled, recordClientLightTrace } from '../lighting/debug/clientLightTrace'
import { EntityLightController } from '../lighting/entity/entityLightController'
import { raycastVoxelSolid } from './thirdPersonVoxelRaycast'
import type { RendererModuleManifest, RegisteredModule, RendererModuleController } from './rendererModuleSystem'
import { BUILTIN_MODULES } from './modules/index'
import { formatPerformanceFactorsDebug, PerformanceMonitor } from '../performanceMonitor'
import { ShaderWarmup } from './shaderWarmup'

type SectionKey = string

/** the futuristic reveal: edges first, then the blocks (longer than the plain fade) */
const FUTURISTIC_REVEAL_SECONDS = 1.4

export class WorldRendererThree extends WorldRendererCommon {
  outputFormat = 'threeJs' as const

  /** r184 removed useLegacyLights; physical intensities ≈ legacy / π. */
  private static readonly LEGACY_TO_PHYSICAL_LIGHT = Math.PI

  protected override isShaderCubeBlocksEnabled(): boolean {
    return this.worldRendererConfig.shaderCubeBlocks === true && !!this.renderer?.capabilities?.isWebGL2
  }

  /** Section occlusion graph (smart / cave cull); forced off in spectator per issue #77. */
  isSmartCullEnabled(): boolean {
    if (this.playerStateReactive.gameMode === 'spectator') return false
    return this.worldRendererConfig.smartCull === true
  }

  isSectionOcclusionVisible(sectionKey: string): boolean {
    if (!this.isSmartCullEnabled()) return true
    return this.chunkMeshManager.isSectionOcclusionVisible(sectionKey)
  }

  /** Entity visibility gate — vanilla LevelRenderer.extractEntities + this project's occlusion requirement. */
  isPositionOcclusionVisible(worldX: number, worldY: number, worldZ: number): boolean {
    if (worldY < this.worldSizeParams.minY || worldY >= this.worldMaxYRender) return true
    const key = this.entitySectionKey(worldX, worldY, worldZ)
    if (this.chunkMeshManager.hasRegisteredOcclusionSection(key) && !this.finishedSections[key]) return false
    return this.isSectionOcclusionVisible(key)
  }

  override addColumn(x: number, z: number, chunk: any, isLightUpdate: boolean) {
    if (!this.active) return
    super.addColumn(x, z, chunk, isLightUpdate)
    this.chunkMeshManager.registerColumnOcclusionGrid(x, z, this.worldMinYRender, this.worldMaxYRender, this.getSectionHeight())
  }

  entitySectionKey(worldX: number, worldY: number, worldZ: number): string {
    const sectionHeight = this.getSectionHeight()
    const x = Math.floor(worldX / 16) * 16
    const y = Math.floor(worldY / sectionHeight) * sectionHeight
    const z = Math.floor(worldZ / 16) * 16
    return `${x},${y},${z}`
  }

  chunkMeshManager: ChunkMeshManager
  get sectionObjects() {
    return this.chunkMeshManager.sectionObjects
  }
  cameraSectionPos: Vec3 = new Vec3(0, 0, 0)
  holdingBlock: IHoldingBlock
  holdingBlockLeft: IHoldingBlock
  scene = new THREE.Scene()
  get realScene() {
    return this.scene
  }
  /** item / entity shader variants compiled before they first come into view */
  shaderWarmup = new ShaderWarmup()
  ambientLight = new THREE.AmbientLight(0xcc_cc_cc, WorldRendererThree.LEGACY_TO_PHYSICAL_LIGHT)
  directionalLight = new THREE.DirectionalLight(0xff_ff_ff, 0.5 * WorldRendererThree.LEGACY_TO_PHYSICAL_LIGHT)
  entities = new Entities(this, (globalThis as any).mcData)
  entityLightController?: EntityLightController
  performanceMonitor!: PerformanceMonitor
  cameraGroupVr?: THREE.Object3D
  material = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, alphaTest: 0.1 })
  itemsTexture!: THREE.Texture
  blockAnimations?: AnimatedBlockTextures
  /** Optional chunk shader effects (waving foliage...), survives world resets unlike chunkMeshManager */
  readonly blockEffects = new BlockEffects()
  /** Screen-space effects (FXAA, bloom, grading...), no-op while all are off */
  readonly postProcessing = new PostProcessing()
  private readonly postEffectSettings: PostEffectSettings = { ...POST_EFFECTS_OFF }
  private postFrameInfo?: PostFrameInfo
  cursorBlock: CursorBlock
  onRender: Array<(deltaTime: number) => void> = []
  private lastRenderTime = 0
  private animatedFov = 0
  private lastFovAnimTime = 0
  private static readonly FOV_TRANSITION_MS = 200
  cameraShake: CameraShake
  cameraContainer!: THREE.Object3D
  media: ThreeJsMedia
  get waitingChunksToDisplay() {
    return this.chunkMeshManager.waitingChunksToDisplay
  }
  waypoints: WaypointsRenderer
  cinimaticScript: CinimaticScriptRunner
  /**
   * Three.js camera used for rendering.
   *
   * **WARNING:** `camera.position` is scene-local (near origin due to sceneOrigin rebasing),
   * NOT world-space. In first-person mode it's `(0,0,0)`; in third-person it's `(0,0,zOffset)`.
   *
   * Use `getCameraPosition()` or `cameraWorldPos` for actual world-space coordinates.
   */
  camera!: THREE.PerspectiveCamera
  renderTimeAvg = 0
  private pendingSectionUpdates = new Map<string, { geometry: MesherGeometryOutput; key: string; type: string; urgent?: boolean; geometryId?: number }>()
  /**
   * Per-section buffering timestamps for `applyPendingSectionUpdates`.
   * Each section gets its own deadline so a continuous stream of updates
   * (e.g. server-side block changes from explosions, pistons, fluid ticks)
   * does not flush freshly added sections together with stale ones via a
   * single global timer.
   */
  private pendingSectionBufferStartTimes = new Map<string, number>()
  private static readonly MAX_SECTION_UPDATE_BUFFER_MS = 500
  // Memory usage tracking (in bytes)
  get estimatedMemoryUsage() {
    return this.chunkMeshManager.getEstimatedMemoryUsage().total
  }
  // Module system
  private modules = {} as Record<string, RegisteredModule>
  sectionsOffsetsAnimations = {} as {
    [chunkKey: string]: {
      time: number
      // also specifies direction
      speedX: number
      speedY: number
      speedZ: number

      currentOffsetX: number
      currentOffsetY: number
      currentOffsetZ: number

      limitX?: number
      limitY?: number
      limitZ?: number
    }
  }
  fountains: Fountain[] = []
  fireworksLegacy: FireworksRenderer
  DEBUG_RAYCAST = false
  skyboxRenderer: SkyboxRenderer
  fireworks: FireworksManager
  sceneOrigin = new SceneOrigin(this.scene)
  /** Camera world position stored in float64 (JS number) for precision */
  cameraWorldPos = { x: 0, y: 0, z: 0 }

  /** Whether we've warned about camera.position access (one-time dev warning) */
  private _cameraPositionAccessWarned = false

  private readonly _tmpCameraPos = new THREE.Vector3()

  private currentPosTween?: tweenJs.Tween<{ x: number; y: number; z: number }>
  private currentRotTween?: tweenJs.Tween<{ pitch: number; yaw: number }>
  private currentCameraTarget: { x: number; y: number; z: number } | null = null
  private currentCameraMovementMode: CameraMovementMode | null = null

  // Pre-allocated objects for getThirdPersonCamera (avoid per-frame allocs)
  private readonly _tpDirection = new THREE.Vector3()
  private readonly _tpPitchQuat = new THREE.Quaternion()
  private readonly _tpYawQuat = new THREE.Quaternion()
  private readonly _tpFinalQuat = new THREE.Quaternion()
  private readonly _tpScenePos = new THREE.Vector3()
  private readonly _tpAxisX = new THREE.Vector3(1, 0, 0)
  private readonly _tpAxisY = new THREE.Vector3(0, 1, 0)
  private readonly _tpChunkWorldPos = new THREE.Vector3()

  get tilesRendered() {
    return this.chunkMeshManager.getTotalTiles()
  }

  get blocksRendered() {
    return this.chunkMeshManager.getTotalBlocks()
  }

  constructor(
    public renderer: THREE.WebGLRenderer,
    public initOptions: GraphicsInitOptions,
    public displayOptions: DisplayWorldOptions
  ) {
    if (!displayOptions.resourcesManager) throw new Error('resourcesManager is required in displayOptions')
    super(displayOptions.resourcesManager, displayOptions, initOptions)

    this.performanceMonitor = new PerformanceMonitor(this.reactiveState.world.instabilityFactors)

    this.renderer = renderer
    const rendererInfo = WorldRendererThree.getRendererInfo(renderer) ?? '...'
    displayOptions.rendererState.renderer = rendererInfo

    // Initialize chunk mesh manager
    this.chunkMeshManager = new ChunkMeshManager(this, this.scene, this.material, this.worldSizeParams.worldHeight, this.viewDistance)
    this.entityLightController = new EntityLightController({
      getLight: (x, y, z) => this.rendererLightCache.getLight(x, y, z),
      getSkyLevel: () => this.chunkMeshManager.getSkyLevel(),
      getLightmapParams: () => this.chunkMeshManager.getLightmapParams(),
      getColumnRevision: (cx, cz) => this.rendererLightCache.getColumnRevision(cx, cz),
      getGlobalRevision: () => this.rendererLightCache.getGlobalRevision(),
      lightingEnabled: () => this.worldRendererConfig.enableLighting !== false && this.worldRendererConfig.enableEntityLighting !== false
    })
    this.onRenderDistanceChanged = viewDistance => {
      this.chunkMeshManager.updateViewDistance(viewDistance)
    }

    // Final lightmap values TBD — compare against https://v99.mcraft.fun/
    if (typeof window !== 'undefined') {
      ;(window as any).setBlockLightmap = (params: { curve?: number; minBrightness?: number; gamma?: number }) => {
        this.chunkMeshManager.setBlockLightmapParams(params)
      }
    }

    this.syncSkyLevelFromTime(this.timeOfTheDay)

    this.cursorBlock = new CursorBlock(this)
    this.holdingBlock = createHoldingBlock(this)
    this.holdingBlockLeft = createHoldingBlock(this, true)

    // Register built-in modules
    for (const manifest of Object.values(BUILTIN_MODULES)) {
      this.registerModule(manifest as RendererModuleManifest)
    }

    // Initialize skybox renderer
    this.skyboxRenderer = new SkyboxRenderer(this.realScene, false, null)
    void this.skyboxRenderer.init()

    this.addDebugOverlay()
    this.resetScene()
    void this.init()

    this.soundSystem = new ThreeJsSound(this)
    this.cameraShake = new CameraShake(this, this.onRender)
    this.media = new ThreeJsMedia(this)
    this.fireworksLegacy = new FireworksRenderer(this)
    this.waypoints = new WaypointsRenderer(this)
    this.cinimaticScript = new CinimaticScriptRunner(
      this,
      (pos, yaw, pitch) => this.setCinimaticCamera(pos, yaw, pitch),
      fov => this.setCinimaticFov(fov),
      () => ({
        position: new Vec3(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z),
        yaw: this.cameraShake.getBaseRotation().yaw,
        pitch: this.cameraShake.getBaseRotation().pitch,
        fov: this.camera.fov
      })
    )
    this.fireworks = new FireworksManager(this.realScene, this.sceneOrigin)

    // this.fountain = new Fountain(this.scene, this.scene, {
    //   position: new THREE.Vector3(0, 10, 0),
    // })

    this.renderUpdateEmitter.on('chunkFinished', (chunkKey: string) => {
      this.finishChunk(chunkKey)
    })
    this.worldSwitchActions()

    // Initialize modules
    this.initializeModules()
  }

  /**
   * Register a renderer module
   */
  registerModule(manifest: RendererModuleManifest): void {
    if (manifest.id in this.modules) {
      console.warn(`Module ${manifest.id} is already registered`)
      return
    }

    const controller = new manifest.controller(this)

    const registered: RegisteredModule = {
      manifest,
      controller,
      enabled: false,
      toggle: () => this.toggleModule(manifest.id)
    }

    this.modules[manifest.id] = registered

    if (manifest.enabledDefault) {
      this.toggleModule(manifest.id, true)
    }
  }

  /**
   * Enable a module
   */
  enableModule(moduleId: string): void {
    const module = this.modules[moduleId]
    if (!module) {
      console.warn(`Module ${moduleId} not found`)
      return
    }

    if (module.enabled) return

    module.enabled = true
    module.controller.enable()

    // Register render callback if provided
    if (module.controller.render) {
      this.onRender.push(module.controller.render)
    }
  }

  /**
   * Disable a module
   */
  disableModule(moduleId: string): void {
    const module = this.modules[moduleId]
    if (!module) {
      console.warn(`Module ${moduleId} not found`)
      return
    }

    if (module.manifest.cannotBeDisabled) {
      console.warn(`Module ${moduleId} cannot be disabled`)
      return
    }

    if (!module.enabled) return

    module.enabled = false
    module.controller.disable()

    // Unregister render callback if provided
    if (module.controller.render) {
      const index = this.onRender.indexOf(module.controller.render)
      if (index > -1) {
        this.onRender.splice(index, 1)
      }
    }
  }

  /**
   * Toggle a module on/off, or force a specific state
   */
  toggleModule(moduleId: string, forceState?: boolean): boolean {
    const module = this.modules[moduleId]
    if (!module) {
      console.warn(`Module ${moduleId} not found`)
      return false
    }

    const targetState = forceState !== undefined ? forceState : !module.enabled

    if (targetState === module.enabled) return module.enabled

    if (!targetState && module.manifest.cannotBeDisabled) {
      console.warn(`Module ${moduleId} cannot be disabled`)
      return true
    }

    module.enabled = targetState

    if (targetState) {
      module.controller.enable()
      // Register render callback if provided
      if (module.controller.render && !this.onRender.includes(module.controller.render)) {
        this.onRender.push(module.controller.render)
      }
    } else {
      module.controller.disable()
      // Unregister render callback if provided
      if (module.controller.render) {
        const index = this.onRender.indexOf(module.controller.render)
        if (index > -1) {
          this.onRender.splice(index, 1)
        }
      }
    }

    return targetState
  }

  setRain(enabled: boolean): void {
    this.worldRendererConfig.isRaining = enabled
    this.toggleModule('rain', enabled)
  }

  /**
   * Dispose all modules
   */
  private disposeModules(): void {
    for (const module of Object.values(this.modules)) {
      module.controller.dispose()
    }
    this.modules = {}
  }

  /**
   * Initialize all registered modules
   */
  private initializeModules(): void {
    // Use updateModulesFromConfig to handle initial state correctly (respects force states and auto-enable)
    this.updateModulesFromConfig()
  }

  /**
   * Get a module controller by ID
   */
  getModule<T = any>(moduleId: string): T | undefined {
    return this.modules[moduleId]?.controller as T | undefined
  }

  protected override anyModuleRequiresHeightmap(): boolean {
    return Object.values(this.modules).some(m => m.enabled && m.manifest.requiresHeightmap)
  }

  /** Returns the active camera container (may differ in VR mode). Used for position resets and rotation. */
  get cameraObject() {
    return this.cameraGroupVr ?? this.cameraContainer
  }

  /**
   * Wraps camera.position in a Proxy that logs a one-time warning when .set/.setX/.setY/.setZ
   * or .x/.y/.z assignment is used with values that look like world coords (|v| > 20).
   * camera.position is scene-local (0,0,0 or 0,0,zOffset). Use cameraWorldPos + sceneOrigin.update().
   */
  private _wrapCameraPositionWithWarning() {
    const realPos = this.camera.position
    const self = this
    const WORLD_COORD_THRESHOLD = 20 // our zOffset is ~4, so 20 catches mistaken world coords
    const looksLikeWorldCoords = (x: number, y: number, z: number) =>
      Math.abs(x) > WORLD_COORD_THRESHOLD || Math.abs(y) > WORLD_COORD_THRESHOLD || Math.abs(z) > WORLD_COORD_THRESHOLD
    const warnOnce = () => {
      if (!self._cameraPositionAccessWarned && typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production') {
        self._cameraPositionAccessWarned = true
        console.warn(
          '[WorldRendererThree] Do not set camera.position to world coordinates — it is scene-local. ' +
            'Use cameraWorldPos and sceneOrigin.update() to move the camera.'
        )
      }
    }
    const proxy = new Proxy(realPos, {
      set(target, prop, value) {
        if ((prop === 'x' || prop === 'y' || prop === 'z') && typeof value === 'number' && Math.abs(value) > WORLD_COORD_THRESHOLD) {
          warnOnce()
        }
        ;(target as any)[prop] = value
        return true
      },
      get(target, prop, receiver) {
        const value = (target as any)[prop]
        if (prop === 'set') {
          return function (x: number, y: number, z: number) {
            if (looksLikeWorldCoords(x, y, z)) warnOnce()
            return (target as THREE.Vector3).set(x, y, z)
          }
        }
        if (prop === 'setX' || prop === 'setY' || prop === 'setZ') {
          return function (v: number) {
            if (Math.abs(v) > WORLD_COORD_THRESHOLD) warnOnce()
            return (target as any)[prop](v)
          }
        }
        if (prop === 'copy') {
          return function (v: THREE.Vector3) {
            if (looksLikeWorldCoords(v.x, v.y, v.z)) warnOnce()
            return (target as THREE.Vector3).copy(v)
          }
        }
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    Object.defineProperty(this.camera, 'position', { value: proxy, configurable: true, enumerable: true })
  }

  worldSwitchActions() {
    this.onWorldSwitched.push(() => {
      this.blockEffects.sectionFade?.reset()
      // clear custom blocks
      this.protocolCustomBlocks.clear()
      // Reset section animations
      this.sectionsOffsetsAnimations = {}
      // Clear waypoints
      this.waypoints.clear()
      // Stop any running cinematic scripts
      this.cinimaticScript.stopScript()
      // Clear fireworks
      this.fireworks.clear()
      this.syncSkyLevelFromTime(this.timeOfTheDay)
    })
  }

  downloadWorldGeometry() {
    downloadWorldGeometry(
      this,
      new THREE.Vector3(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z),
      this.cameraShake.getBaseRotation(),
      'world-geometry.json'
    )
  }

  updateEntity(e, isPosUpdate = false) {
    const headPose = resolveEntityHeadPose(e)
    const overrides = {
      rotation: {
        head: {
          x: headPose.pitch,
          y: headPose.headYaw,
          z: 0
        }
      }
    }
    if (isPosUpdate) {
      this.entities.updateEntityPosition(e, false, overrides, e.headRotationOnly === true)
    } else {
      this.entities.update(e, overrides)
    }
  }

  updatePlayerEntity(e: any) {
    this.entities.handlePlayerEntity(e)
  }

  resetScene() {
    this.sceneOrigin.update(0, 0, 0)
    this.cameraWorldPos.x = 0
    this.cameraWorldPos.y = 0
    this.cameraWorldPos.z = 0

    this.scene.matrixAutoUpdate = false // for perf
    this.scene.background = new THREE.Color(this.initOptions.config.sceneBackground)
    this.scene.add(this.ambientLight)
    this.directionalLight.position.set(1, 1, 0.5).normalize()
    this.directionalLight.castShadow = true
    this.scene.add(this.directionalLight)

    const size = this.renderer.getSize(new THREE.Vector2())
    this.camera = new THREE.PerspectiveCamera(75, size.x / size.y, 0.1, 1000)
    this._wrapCameraPositionWithWarning()
    this.cameraContainer = new THREE.Object3D()
    this.cameraContainer.add(this.camera)
    this.scene.add(this.cameraContainer)
  }

  override watchReactivePlayerState() {
    super.watchReactivePlayerState()
    this.onReactivePlayerStateUpdated('inWater', value => {
      this.skyboxRenderer.updateWaterState(value, this.playerStateReactive.waterBreathing)
    })
    this.onReactivePlayerStateUpdated('waterBreathing', value => {
      this.skyboxRenderer.updateWaterState(this.playerStateReactive.inWater, value)
    })
    this.onReactivePlayerStateUpdated('ambientLight', value => {
      if (!value) return
      this.ambientLight.intensity = value * WorldRendererThree.LEGACY_TO_PHYSICAL_LIGHT
    })
    this.onReactivePlayerStateUpdated('directionalLight', value => {
      if (!value) return
      this.directionalLight.intensity = value * WorldRendererThree.LEGACY_TO_PHYSICAL_LIGHT
    })
    this.onReactivePlayerStateUpdated('lookingAtBlock', value => {
      this.cursorBlock.setHighlightCursorBlock(value ? new Vec3(value.x, value.y, value.z) : null, value?.shapes)
    })
    this.onReactivePlayerStateUpdated('diggingBlock', value => {
      if (value && (value.stage == null || value.stage === 0) && isClientLightTraceEnabled()) {
        recordClientLightTrace({ phase: 'inputClick', sectionKey: `${value.x},${value.y},${value.z}` })
      }
      this.cursorBlock.updateBreakAnimation(value ? { x: value.x, y: value.y, z: value.z } : undefined, value?.stage ?? null, value?.mergedShape)
    })
    this.onReactivePlayerStateUpdated('perspective', value => {
      // Update camera perspective when it changes
      const vecPos = new Vec3(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)
      this.updateCamera(vecPos, this.cameraShake.getBaseRotation().yaw, this.cameraShake.getBaseRotation().pitch)
      // todo also update camera when block within camera was changed
    })
  }

  override watchReactiveConfig() {
    super.watchReactiveConfig()
    this.onReactiveConfigUpdated('showChunkBorders', value => {
      this.updateShowChunksBorder(value)
    })
    this.onReactiveConfigUpdated('defaultSkybox', value => {
      this.skyboxRenderer.updateDefaultSkybox(value)
    })
    this.onReactiveConfigUpdated('shaderCubeDebugMode', () => {
      this.chunkMeshManager.syncCubeShaderUniforms()
      this.chunkMeshManager.syncLegacyShaderUniforms()
    })
    const pushShading = () => {
      const cfg = this.worldRendererConfig
      this.chunkMeshManager.setShadingTheme(cfg.shadingTheme, cfg.cardinalLight)
    }
    this.onReactiveConfigUpdated('shadingTheme', pushShading)
    this.onReactiveConfigUpdated('cardinalLight', pushShading)
    // set the fade mode right away: block materials then compile with it (switching it later recompiles them once)
    this.onReactiveConfigUpdated('futuristicReveal', () => {
      this.syncSectionFade(performance.now())
    })
    this.onReactiveConfigUpdated('chunkFadeMs', () => {
      this.syncSectionFade(performance.now())
    })
    this.onReactiveConfigUpdated(
      'enableLighting',
      () => {
        this.rerenderAllChunks()
      },
      false
    )
    this.onReactiveDebugUpdated('disableEntities', () => {
      this.entities.syncSceneAttachment()
    })

    let currentHandRenderer = this.displayOptions.inWorldRenderingConfig.handRenderer
    this.onReactiveConfigUpdated('handRenderer', value => {
      if (value === currentHandRenderer) return
      currentHandRenderer = value
      const wasReady = this.holdingBlock.ready
      const wasReadyLeft = this.holdingBlockLeft.ready
      this.holdingBlock.dispose()
      this.holdingBlockLeft.dispose()
      this.holdingBlock = createHoldingBlock(this)
      this.holdingBlockLeft = createHoldingBlock(this, true)
      if (wasReady) {
        this.holdingBlock.ready = true
        this.holdingBlock.updateItem()
      }
      if (wasReadyLeft) {
        this.holdingBlockLeft.ready = true
        this.holdingBlockLeft.updateItem()
      }
    })

    // Watch for config changes that affect modules
    this.onReactiveConfigUpdated('*' as any, () => {
      this.updateModulesFromConfig()
    })

    // Initial update
    this.updateModulesFromConfig()
  }

  /**
   * Update module states based on config (force states and auto-enable checks)
   */
  private updateModulesFromConfig(): void {
    const { moduleStates } = this.worldRendererConfig

    for (const [moduleId, module] of Object.entries(this.modules)) {
      const forceState = moduleStates[moduleId]

      // Check force states first
      if (forceState === 'enabled') {
        if (!module.enabled) {
          this.toggleModule(moduleId, true)
        }
        continue
      }

      if (forceState === 'disabled') {
        if (module.enabled && !module.manifest.cannotBeDisabled) {
          this.toggleModule(moduleId, false)
        }
        continue
      }

      // Auto mode: use autoEnableCheck if available, otherwise use enabledDefault
      if (forceState === 'auto' || forceState === undefined) {
        if (module.controller.autoEnableCheck) {
          const shouldEnable = module.controller.autoEnableCheck()

          if (shouldEnable && !module.enabled) {
            this.toggleModule(moduleId, true)
          } else if (!shouldEnable && module.enabled && !module.manifest.cannotBeDisabled) {
            this.toggleModule(moduleId, false)
          }
        } else {
          // No autoEnableCheck: use enabledDefault
          const shouldEnable = module.manifest.enabledDefault ?? false
          if (shouldEnable && !module.enabled) {
            this.toggleModule(moduleId, true)
          } else if (!shouldEnable && module.enabled && !module.manifest.cannotBeDisabled) {
            this.toggleModule(moduleId, false)
          }
        }
      }
    }
  }

  changeHandSwingingState(isAnimationPlaying: boolean, isLeft = false) {
    const holdingBlock = isLeft ? this.holdingBlockLeft : this.holdingBlock
    if (isAnimationPlaying) {
      holdingBlock.startSwing()
    } else {
      holdingBlock.stopSwing()
    }
  }

  async updateAssetsData(): Promise<void> {
    const resources = this.resourcesManager.currentResources

    const oldTexture = this.material.map
    const oldItemsTexture = this.itemsTexture

    const texture = loadThreeJsTextureFromBitmap(resources.blocksAtlasImage!)
    texture.needsUpdate = true
    texture.flipY = false
    // nearest filtering never samples mipmaps, but three would regenerate them for the whole atlas on every animated texture update
    texture.generateMipmaps = false
    this.material.map = texture
    this.setupBlockAnimations(texture, resources)
    this.blockEffects.setTileFlagsFromAtlas(resources.blocksAtlasJson)
    this.chunkMeshManager.syncCubeShaderUniforms()
    this.chunkMeshManager.syncLegacyShaderUniforms()

    const itemsTexture = loadThreeJsTextureFromBitmap(resources.itemsAtlasImage!)
    itemsTexture.needsUpdate = true
    itemsTexture.flipY = false
    this.itemsTexture = itemsTexture

    if (oldTexture) {
      oldTexture.dispose()
    }
    if (oldItemsTexture) {
      oldItemsTexture.dispose()
    }
    // cached 3D item meshes cut from the old atlases
    clearUnusedItemGeometries()

    await super.updateAssetsData()
    this.onAllTexturesLoaded()
    if (Object.keys(this.loadedChunks).length > 0) {
      console.log('rerendering chunks because of texture update')
      this.rerenderAllChunks()
    }
  }

  private setupBlockAnimations(atlasTexture: THREE.Texture, resources: NonNullable<typeof this.resourcesManager.currentResources>) {
    this.blockAnimations?.dispose()
    this.blockAnimations = undefined
    if (!resources.blockAnimationAssets) return
    try {
      const { animations, framesImage } = resources.blockAnimationAssets
      const replaced = new Set(resources.replacedBlockTextures)
      this.blockAnimations = createAnimatedBlockTextures({
        atlasTexture,
        atlasJson: resources.blocksAtlasJson,
        version: resources.texturesVersion,
        animations,
        framesImage,
        skip: name => replaced.has(name)
      })
    } catch (err) {
      console.warn('Animated block textures are disabled:', err)
    }
  }

  onAllTexturesLoaded() {
    this.holdingBlock.ready = true
    this.holdingBlock.updateItem()
    this.holdingBlockLeft.ready = true
    this.holdingBlockLeft.updateItem()
  }

  changeBackgroundColor(color: [number, number, number]): void {
    this.realScene.background = new THREE.Color(color[0], color[1], color[2])
  }

  changeCardinalLight(cardinalLight: string): void {
    this.worldRendererConfig.cardinalLight = cardinalLight
  }

  timeUpdated(newTime: number): void {
    for (const module of Object.values(this.modules)) {
      ;(module.controller as { updateTimeOfDay?: (time: number) => void }).updateTimeOfDay?.(newTime)
    }

    this.skyboxRenderer.updateTime(newTime)
    this.syncSkyLevelFromTime(newTime)
  }

  moonPhaseUpdated(phase: number): void {
    for (const module of Object.values(this.modules)) {
      ;(module.controller as { updateMoonPhase?: (phase: number) => void }).updateMoonPhase?.(phase)
    }
  }

  private syncSkyLevelFromTime(timeOfDay: number): void {
    const skyLevel = calculateSkyLightSimple(timeOfDay) / 15
    this.chunkMeshManager.setSkyLevel(skyLevel)
  }

  protected onDayCycleSkyLightChanged(_skyLight: number): void {
    // Sky cap is driven by u_skyLevel uniform; no remesh on day/night.
  }

  biomeUpdated(biome: Biome): void {
    if (biome?.temperature !== undefined) {
      this.skyboxRenderer.updateTemperature(biome.temperature)
    }
  }

  biomeReset(): void {
    // Reset to default temperature when biome is unknown
    this.skyboxRenderer.updateTemperature(DEFAULT_TEMPERATURE)
  }

  getItemRenderData(item: Record<string, any>, specificProps: ItemSpecificContextProperties) {
    return getItemUv(item, specificProps, this.resourcesManager, this.playerStateReactive)
  }

  async demoModel() {
    //@ts-expect-error
    const pos = cursorBlockRel(0, 1, 0).position

    const mesh = (await getMyHand())!
    // mesh.rotation.y = THREE.MathUtils.degToRad(90)
    setBlockPosition(mesh, pos)
    const helper = new THREE.BoxHelper(mesh, 0xff_ff_00)
    mesh.add(helper)
    this.realScene.add(mesh)
  }

  demoItem() {
    //@ts-expect-error
    const pos = cursorBlockRel(0, 1, 0).position
    const { mesh } = this.entities.getItemMesh(
      {
        itemId: 541
      },
      {}
    )!
    mesh.position.set(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5)
    // mesh.scale.set(0.5, 0.5, 0.5)
    const helper = new THREE.BoxHelper(mesh, 0xff_ff_00)
    mesh.add(helper)
    this.realScene.add(mesh)
  }

  debugOverlayAdded = false

  /** Auto smoothness / resolution line for the advanced stats (set by the backend, see DocumentRenderer.pacingStatusText) */

  pacingStatusText: (() => string) | undefined
  addDebugOverlay() {
    if (this.debugOverlayAdded) return
    this.debugOverlayAdded = true
    const pane = addNewStat('debug-overlay', 80, 0, undefined, { className: MC_RENDERER_DEBUG_OVERLAY_CLASS })
    setInterval(() => {
      pane.setVisibility(this.displayAdvancedStats)
      if (this.displayAdvancedStats) {
        const formatFull = (num: number) => new Intl.NumberFormat('en-US', {}).format(num)
        const formatCompact = (num: number) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(num)
        let text = ''
        text += `TE: ${formatFull(this.renderer.info.memory.textures)} `
        const gb = this.chunkMeshManager.getGlobalBufferStats()
        if (gb.shaderFaces) {
          const s = gb.shaderFaces
          text += `CUBE: ${formatCompact(s.used)}/${formatCompact(s.capacity)}f `
        }
        if (gb.legacyOpaque) {
          const s = gb.legacyOpaque
          text += `LEG-O: ${formatCompact(s.used)}/${formatCompact(s.capacity)}q `
        }
        if (gb.legacyBlend) {
          const s = gb.legacyBlend
          text += `LEG-B: ${formatCompact(s.used)}/${formatCompact(s.capacity)}q `
        }
        const drawn = this.chunkMeshManager.getDrawnStats()
        text += `DRAWN: ${formatCompact(drawn.cubeFaces)}f ${formatCompact(drawn.legacyOpaqueQuads)}q ${formatCompact(drawn.legacyBlendQuads)}q `
        text += `MEM: ${this.chunkMeshManager.getEstimatedMemoryUsage().total} `
        const camCollisionBytes = this.cameraCollisionBlockCache.getAllocatedBytes()
        if (camCollisionBytes > 0) {
          text += `CAM: ${formatCompact(camCollisionBytes)}b `
        }
        const pf = formatPerformanceFactorsDebug(this.reactiveState.world.instabilityFactors)
        if (pf) text += `PF: ${pf} `
        const occStats = this.chunkMeshManager.getOcclusionRebuildStats()
        if (occStats.nodeCount > 0) {
          text += `OCC: ${occStats.durationMs.toFixed(1)}ms/${occStats.nodeCount}n `
        }
        // entities can be seen in F3
        const pacing = this.pacingStatusText?.()
        pane.updateText(pacing ? `${pacing}\n${text}` : text)
        this.backendInfoReport = text
      }
    }, 200)
  }

  /**
   * Optionally update data that are depedendent on the viewer position
   */
  updatePosDataChunk(key: string) {
    const sectionObj = this.sectionObjects[key]
    if (!sectionObj) return

    const [x, y, z] = key.split(',').map(x => Math.floor(+x / 16))
    // sum of distances: x + y + z
    const chunkDistance = Math.abs(x - this.cameraSectionPos.x) + Math.abs(y - this.cameraSectionPos.y) + Math.abs(z - this.cameraSectionPos.z)
    const renderOrder = 500 - chunkDistance

    // Cubes in globalBlockBuffer may leave sectionObj.mesh unset.
    const drawable = sectionObj.mesh ?? sectionObj.children.find(child => child.name === 'mesh')
    if (drawable) {
      drawable.renderOrder = renderOrder
    }
  }

  cameraSectionPositionUpdate() {
    // eslint-disable-next-line guard-for-in
    for (const key in this.sectionObjects) {
      const value = this.sectionObjects[key]
      if (!value) continue
      this.updatePosDataChunk(key)
    }
  }

  getDir(current: number, origin: number) {
    if (current === origin) return 0
    return current < origin ? 1 : -1
  }

  finishChunk(chunkKey: string) {
    // Reveal all sections of this chunk that were held invisible by the
    // "Batch Chunks Display" (`_renderByChunks`) option. No-op when the
    // option is off — `waitingChunksToDisplay` is empty in that case.
    this.chunkMeshManager.finishChunkDisplay(chunkKey)
  }

  /** time spent installing buffered section meshes (debug, `getSectionsDebugState`) */
  sectionFlushMs = 0

  private applyPendingSectionUpdates() {
    if (this.pendingSectionUpdates.size === 0) return
    const flushStart = performance.now()
    try {
      this.applyPendingSectionUpdatesInner()
    } finally {
      this.sectionFlushMs += performance.now() - flushStart
    }
  }

  private applyPendingSectionUpdatesInner() {
    const now = performance.now()
    // Face-adjacent buffered sections are installed as one group: a lone
    // install would show the neighbour's faces still culled against the old
    // block state, i.e. a see-through hole (sky flash) on dig/place.
    const ready = selectReadySectionFlushes({
      pendingKeys: this.pendingSectionUpdates.keys(),
      startedAt: key => this.pendingSectionBufferStartTimes.get(key),
      now,
      maxBufferMs: WorldRendererThree.MAX_SECTION_UPDATE_BUFFER_MS,
      sectionHeight: this.getSectionHeight(),
      isOutstanding: key => this.sectionsWaiting.has(key) && !this.pendingSectionUpdates.has(key),
      ...(this.lightCoordinator.isSessionLive()
        ? {
            isTopologyOutstanding: (key: string) => this.lightCoordinator.pendingTopologyBySection.has(key) && !this.pendingSectionUpdates.has(key)
          }
        : {}),
      hasSectionObject: key => !!this.sectionObjects[key],
      isBlockChanged: key => this.blockChangedSections.has(key),
      isBlockChangeUpdate: key => !!this.pendingSectionUpdates.get(key)?.urgent
    })

    if (ready.length === 0) return

    // a block change installed without its neighbour: the hole shows the sky until that neighbour arrives (slow worker / busy main thread)
    const late = ready.find(item => item.missingBlockChangeNeighbors)
    if (late) {
      console.warn(
        `[renderer] block change at ${late.key} installed after ${WorldRendererThree.MAX_SECTION_UPDATE_BUFFER_MS} ms without its neighbour(s), a hole may show until they arrive:`,
        Object.fromEntries(late.missingBlockChangeNeighbors!.map(key => [key, this.describeSectionPipeline(key)]))
      )
    }

    for (const { key, reason } of ready) {
      const update = this.pendingSectionUpdates.get(key)!
      this.pendingSectionUpdates.delete(key)
      this.pendingSectionBufferStartTimes.delete(key)
      if (isClientLightTraceEnabled()) {
        recordClientLightTrace({
          phase: 'flush',
          sectionKey: key,
          flushReason: reason
        })
      }

      const chunkCoords = update.key.split(',')
      const chunkKey = `${chunkCoords[0]},${chunkCoords[2]}`

      if (!this.loadedChunks[chunkKey] || !this.active) {
        this.chunkMeshManager.releaseSection(update.key)
        this.installedGeometryIds.delete(update.key)
        continue
      }

      const decision = this.lightCoordinator.evaluateOwnerGeometry(update)
      if (!decision.accepted || update.geometry?.hadErrors) {
        this.lightCoordinator.noteRejectedOwnerGeometry(update.key, undefined, { expectLaterFinished: false })
        continue
      }
      this.lightCoordinator.acknowledgeAcceptedTopology(update)
      if (decision.keepCovering) this.lightCoordinator.maybeDispatchCoveringRemesh(update.key)

      this.noteInstalledGeometry(update.key, update.geometryId, update.geometry)
      if (!this.chunkMeshManager.sectionHasRenderableContent(update.geometry)) {
        this.chunkMeshManager.releaseSection(update.key)
        this.chunkMeshManager.registerSectionOcclusion(update.key, update.geometry)
        continue
      }

      this.chunkMeshManager.updateSection(update.key, update.geometry)
      this.updatePosDataChunk(update.key)
    }
  }

  private clearPendingSectionUpdatesForChunk(x: number, z: number) {
    for (const key of [...this.pendingSectionUpdates.keys()]) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) {
        this.pendingSectionUpdates.delete(key)
        this.pendingSectionBufferStartTimes.delete(key)
      }
    }
  }

  /** which mesher geometry the section shows now (undefined: one without an id, so the mesher must send the next in full) */
  private noteInstalledGeometry(key: string, geometryId: number | undefined, geometry: MesherGeometryOutput) {
    if (sectionTrace.enabled) noteInstalledSignature(key, geometry as unknown as Parameters<typeof noteInstalledSignature>[1])
    if (typeof geometryId === 'number') this.installedGeometryIds.set(key, geometryId)
    else this.installedGeometryIds.delete(key)
  }

  handleWorkerMessage(data: { geometry: MesherGeometryOutput; key; type; geometryId?: number; unchanged?: boolean; sameAs?: number }): void {
    if (data.type === 'geometry') {
      const chunkCoords = data.key.split(',')
      const chunkKey = `${chunkCoords[0]},${chunkCoords[2]}`
      if (!this.loadedChunks[chunkKey] || !this.active) {
        this.pendingSectionUpdates.delete(data.key)
        this.pendingSectionBufferStartTimes.delete(data.key)
        return
      }

      const decision = this.lightCoordinator.evaluateOwnerGeometry(data)
      if (!decision.accepted || data.geometry?.hadErrors) {
        // A live owner will publish a replacement mesh. A plain mesher error will not, and
        // swallowing its sectionFinished leaves the column unfinished forever.
        const expectLaterFinished = !decision.accepted && this.lightCoordinator.isSessionLive()
        this.lightCoordinator.noteRejectedOwnerGeometry(data.key, undefined, { expectLaterFinished })
        return
      }
      this.lightCoordinator.acknowledgeAcceptedTopology(data)
      if (decision.keepCovering) this.lightCoordinator.maybeDispatchCoveringRemesh(data.key)

      if (data.unchanged) {
        // the mesher made the same mesh the section shows: keep it. If what is shown is not the mesh it compared with (replaced or dropped
        // meanwhile, or a newer one is buffered), ask for the full mesh.
        if (this.installedGeometryIds.get(data.key) !== data.sameAs || this.pendingSectionUpdates.has(data.key)) this.requestFullGeometry(data.key)
        return
      }

      if (this.sectionObjects[data.key]) {
        this.pendingSectionUpdates.set(data.key, data)
        // Per-section deadline: only set if we don't already have one, so
        // repeated updates to the same section don't postpone its flush.
        if (!this.pendingSectionBufferStartTimes.has(data.key)) {
          this.pendingSectionBufferStartTimes.set(data.key, performance.now())
        }
        if (isClientLightTraceEnabled()) {
          recordClientLightTrace({
            phase: 'pending',
            sectionKey: data.key,
            queueDepth: this.pendingSectionUpdates.size
          })
        }
        return
      }

      this.noteInstalledGeometry(data.key, data.geometryId, data.geometry)
      if (!this.chunkMeshManager.sectionHasRenderableContent(data.geometry)) {
        this.chunkMeshManager.releaseSection(data.key)
        this.chunkMeshManager.registerSectionOcclusion(data.key, data.geometry)
        return
      }
      this.chunkMeshManager.updateSection(data.key, data.geometry)
      this.updatePosDataChunk(data.key)
    }
  }

  getCameraPosition(target?: THREE.Vector3): THREE.Vector3 {
    return (target ?? this._tmpCameraPos).set(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)
  }

  getSectionCameraPosition() {
    const pos = this.getCameraPosition()
    return new Vec3(Math.floor(pos.x / 16), Math.floor(pos.y / 16), Math.floor(pos.z / 16))
  }

  updateCameraSectionPos() {
    const newSectionPos = this.getSectionCameraPosition()
    if (!this.cameraSectionPos.equals(newSectionPos)) {
      this.cameraSectionPos = newSectionPos
      this.cameraSectionPositionUpdate()
    }
  }

  setFirstPersonCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions) {
    const yOffset = this.playerStateReactive.eyeHeight

    this.updateCamera(pos?.offset(0, yOffset, 0) ?? null, yaw, pitch, options)
    // this.media.tryIntersectMedia()
    this.updateCameraSectionPos()
  }

  getThirdPersonCamera(pos: THREE.Vector3 | null, yaw: number, pitch: number) {
    pos ??= new THREE.Vector3(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)

    // Calculate camera offset based on perspective
    const isBack = this.playerStateReactive.perspective === 'third_person_back'
    const distance = 4 // Default third person distance

    // Calculate direction vector using proper world orientation
    // We need to get the camera's current look direction and use that for positioning

    // Create a direction vector that represents where the camera is looking
    // This matches the Three.js camera coordinate system
    const direction = this._tpDirection.set(0, 0, -1) // Forward direction in camera space

    // Apply the same rotation that's applied to the camera container
    const pitchQuat = this._tpPitchQuat.setFromAxisAngle(this._tpAxisX, pitch)
    const yawQuat = this._tpYawQuat.setFromAxisAngle(this._tpAxisY, yaw)
    const finalQuat = this._tpFinalQuat.multiplyQuaternions(yawQuat, pitchQuat)

    // Transform the direction vector by the camera's rotation
    direction.applyQuaternion(finalQuat)

    // For back view, we want the camera behind the player (opposite to view direction)
    // For front view, we want the camera in front of the player (same as view direction)
    if (isBack) {
      direction.multiplyScalar(-1)
    }

    // Create debug visualization if advanced stats are enabled
    if (this.DEBUG_RAYCAST) {
      this.debugRaycast(pos, direction, distance)
    }

    /** Swept-sphere radius for third-person camera collision (baked into voxel AABB expansion). */
    const CAMERA_COLLISION_RADIUS = 0.25
    /** Hard floor only guards zero/negative; never clamp up past a hit distance. */
    const MIN_CAMERA_DISTANCE = 0.05
    /** Eye→camera minimum so the lens stays outside the player head when a wall squeeze would pull closer. */
    const MIN_THIRD_PERSON_BODY_CLEARANCE = 0.4

    const blockCache = this.cameraCollisionBlockCache
    const voxelHit = raycastVoxelSolid(
      pos.x,
      pos.y,
      pos.z,
      direction.x,
      direction.y,
      direction.z,
      distance,
      CAMERA_COLLISION_RADIUS,
      MIN_CAMERA_DISTANCE,
      (bx, by, bz) => blockCache.isSolidBlock(bx, by, bz)
    )

    let finalDistance = distance
    if (voxelHit !== undefined) {
      finalDistance = Math.min(finalDistance, voxelHit.distance)
    }
    if (finalDistance < MIN_THIRD_PERSON_BODY_CLEARANCE) {
      finalDistance = MIN_THIRD_PERSON_BODY_CLEARANCE
    }

    return new Vec3(pos.x + direction.x * finalDistance, pos.y + direction.y * finalDistance, pos.z + direction.z * finalDistance)
  }

  private debugRaycastHelper?: THREE.ArrowHelper
  private debugHitPoint?: THREE.Mesh

  private debugRaycast(pos: THREE.Vector3, direction: THREE.Vector3, distance: number) {
    // Remove existing debug objects
    if (this.debugRaycastHelper) {
      this.realScene.remove(this.debugRaycastHelper)
      this.debugRaycastHelper = undefined
    }
    if (this.debugHitPoint) {
      this.realScene.remove(this.debugHitPoint)
      this.debugHitPoint = undefined
    }

    // Convert world position to scene-relative coordinates
    const scenePos = new THREE.Vector3(this.sceneOrigin.toSceneX(pos.x), this.sceneOrigin.toSceneY(pos.y), this.sceneOrigin.toSceneZ(pos.z))

    // Create raycast arrow
    this.debugRaycastHelper = new THREE.ArrowHelper(
      direction.clone().normalize(),
      scenePos,
      distance,
      0xff_00_00, // Red color
      distance * 0.1,
      distance * 0.05
    )
    this.realScene.add(this.debugRaycastHelper)

    // Create hit point indicator
    const hitGeometry = new THREE.SphereGeometry(0.2, 8, 8)
    const hitMaterial = new THREE.MeshBasicMaterial({ color: 0x00_ff_00 })
    this.debugHitPoint = new THREE.Mesh(hitGeometry, hitMaterial)
    this.debugHitPoint.position.copy(scenePos).add(direction.clone().multiplyScalar(distance))
    this.realScene.add(this.debugHitPoint)
  }

  prevFramePerspective = null as string | null

  setCinimaticCamera(pos: Vec3, yaw: number, pitch: number): void {
    // Directly set camera position and rotation for cinematic mode
    this.cameraWorldPos.x = pos.x
    this.cameraWorldPos.y = pos.y
    this.cameraWorldPos.z = pos.z
    this.sceneOrigin.update(pos.x, pos.y, pos.z)
    this.cameraObject.position.set(0, 0, 0)
    this.cameraShake.setBaseRotation(pitch, yaw)
    this.updateCameraSectionPos()
  }

  setCinimaticFov(fov: number): void {
    this.animatedFov = fov
    this.camera.fov = fov
    this.camera.updateProjectionMatrix()
  }

  private updateSmoothFov(): void {
    if (this.cinimaticScript.running) return

    const baseFov = this.displayOptions.inWorldRenderingConfig.fov
    const mult = this.playerStateReactive.fovMultiplier
    const targetFov = baseFov * (Number.isFinite(mult) ? mult : 1)

    const now = performance.now()
    if (this.animatedFov === 0) {
      this.animatedFov = targetFov
    }

    if (Math.abs(this.animatedFov - targetFov) >= 0.01) {
      const elapsed = now - this.lastFovAnimTime
      const progress = Math.min(elapsed / WorldRendererThree.FOV_TRANSITION_MS, 1)
      const easeOutCubic = (t: number) => 1 - (1 - t) ** 3
      this.animatedFov += (targetFov - this.animatedFov) * easeOutCubic(progress)
      if (Math.abs(this.animatedFov - targetFov) < 0.01) {
        this.animatedFov = targetFov
      }
    } else {
      this.animatedFov = targetFov
    }
    this.lastFovAnimTime = now

    if (this.camera.fov !== this.animatedFov) {
      this.camera.fov = this.animatedFov
      this.camera.updateProjectionMatrix()
    }
  }

  updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void {
    // Skip position/rotation updates if cinematic script is running
    if (this.cinimaticScript.running) {
      return
    }

    if (pos) {
      if (this.renderer.xr.isPresenting) {
        pos.y -= this.camera.position.y // Fix Y position of camera in world
      }

      const movementMode: CameraMovementMode = this.playerStateUtils.isSpectatingEntity() ? 'spectating' : (options?.movementMode ?? 'local-player')
      const instant = options?.instant === true || this.displayOptions.inWorldRenderingConfig.instantCameraUpdate === true
      const target = { x: pos.x, y: pos.y, z: pos.z }
      const restartTween = shouldRestartCameraPositionTween({
        target,
        currentTarget: this.currentCameraTarget,
        movementMode,
        previousMovementMode: this.currentCameraMovementMode,
        instant
      })
      const tweenDelay = getCameraMovementTweenDurationMs(movementMode, instant)

      if (restartTween) {
        this.currentCameraTarget = { ...target }
        this.currentCameraMovementMode = movementMode
        this.currentPosTween?.stop()
        if (instant || tweenDelay === 0) {
          this.cameraWorldPos.x = target.x
          this.cameraWorldPos.y = target.y
          this.cameraWorldPos.z = target.z
          this.sceneOrigin.update(target.x, target.y, target.z)
          this.cameraObject.position.set(0, 0, 0)
          this.currentPosTween = undefined
        } else {
          this.currentPosTween = new tweenJs.Tween(this.cameraWorldPos)
            .to(target, tweenDelay)
            .onUpdate(() => {
              this.sceneOrigin.update(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)
              this.cameraObject.position.set(0, 0, 0)
            })
            .start()
        }
      }
    }

    if (this.playerStateUtils.isSpectatingEntity()) {
      const rotation = this.cameraShake.getBaseRotation()
      // wrap in the correct direction
      let yawOffset = 0
      const halfPi = Math.PI / 2
      if (rotation.yaw < halfPi && yaw > Math.PI + halfPi) {
        yawOffset = -Math.PI * 2
      } else if (yaw < halfPi && rotation.yaw > Math.PI + halfPi) {
        yawOffset = Math.PI * 2
      }
      this.currentRotTween?.stop()
      this.currentRotTween = new tweenJs.Tween(rotation)
        .to({ pitch, yaw: yaw + yawOffset }, 100)
        .onUpdate(params => this.cameraShake.setBaseRotation(params.pitch, params.yaw - yawOffset))
        .start()
    } else {
      this.currentRotTween?.stop()
      this.cameraShake.setBaseRotation(pitch, yaw)

      const { perspective } = this.playerStateReactive
      if (perspective === 'third_person_back' || perspective === 'third_person_front') {
        // Use getThirdPersonCamera for proper raycasting with max distance of 4
        const currentWorldPos = new THREE.Vector3(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)
        const thirdPersonPos = this.getThirdPersonCamera(currentWorldPos, yaw, pitch)

        const distance = currentWorldPos.distanceTo(new THREE.Vector3(thirdPersonPos.x, thirdPersonPos.y, thirdPersonPos.z))
        // Apply Z offset based on perspective and calculated distance
        const zOffset = perspective === 'third_person_back' ? distance : -distance
        this.camera.position.set(0, 0, zOffset)

        if (perspective === 'third_person_front') {
          // Flip camera view 180 degrees around Y axis for front view
          this.camera.rotation.set(0, Math.PI, 0)
        } else {
          this.camera.rotation.set(0, 0, 0)
        }
      } else {
        // Only reset z (clears third-person offset); x/y are managed by CameraShake for bobbing
        this.camera.position.z = 0
        this.camera.rotation.set(0, 0, 0)

        // remove any debug raycasting
        if (this.debugRaycastHelper) {
          this.realScene.remove(this.debugRaycastHelper)
          this.debugRaycastHelper = undefined
        }
        if (this.debugHitPoint) {
          this.realScene.remove(this.debugHitPoint)
          this.debugHitPoint = undefined
        }
      }
    }

    this.updateCameraSectionPos()
  }

  debugChunksVisibilityOverride() {
    const {
      chunksRenderAboveOverride,
      chunksRenderBelowOverride,
      chunksRenderDistanceOverride,
      chunksRenderAboveEnabled,
      chunksRenderBelowEnabled,
      chunksRenderDistanceEnabled
    } = this.reactiveDebugParams

    const sectionHeight = this.getSectionHeight()
    const baseY = this.cameraSectionPos.y * sectionHeight

    if (
      (this.displayOptions.inWorldRenderingConfig.enableDebugOverlay && chunksRenderAboveOverride !== undefined) ||
      chunksRenderBelowOverride !== undefined ||
      chunksRenderDistanceOverride !== undefined
    ) {
      for (const [key, object] of Object.entries(this.sectionObjects)) {
        if (object._waitingForChunkDisplay) continue
        const [x, y, z] = key.split(',').map(Number)
        const isVisible =
          // eslint-disable-next-line no-constant-binary-expression, sonarjs/no-redundant-boolean
          chunksRenderAboveEnabled && chunksRenderAboveOverride !== undefined
            ? y <= baseY + chunksRenderAboveOverride
            : true &&
                // eslint-disable-next-line @stylistic/indent-binary-ops, no-constant-binary-expression, sonarjs/no-redundant-boolean
                chunksRenderBelowEnabled &&
                chunksRenderBelowOverride !== undefined
              ? y >= baseY - chunksRenderBelowOverride
              : true &&
                  // eslint-disable-next-line @stylistic/indent-binary-ops
                  chunksRenderDistanceEnabled &&
                  chunksRenderDistanceOverride !== undefined
                ? Math.abs(y - baseY) <= chunksRenderDistanceOverride
                : true

        object.visible = isVisible
      }
    } else {
      // No debug visibility override active — defer to the manager so the
      // performance-based override distance (set by `recordRenderTime` /
      // `autoLowerRenderDistance`) is honored, instead of force-showing every
      // section every frame and clobbering it.
      this.chunkMeshManager.updateSectionsVisibility()
    }
  }

  render(sizeChanged = false) {
    this.currentRenderedFrames++
    if (this.reactiveDebugParams.stopRendering) return
    this.debugChunksVisibilityOverride()
    const start = performance.now()
    this.lastRendered = performance.now()
    const deltaTime = this.lastRenderTime > 0 ? Math.min(Math.max((start - this.lastRenderTime) / 1000, 0), 0.1) : 1 / 60
    this.lastRenderTime = start
    this.cursorBlock.render()
    this.updateSectionOffsets()

    // Update skybox position to follow camera
    const cameraPos = this.getCameraPosition()
    this.skyboxRenderer.update(cameraPos, this.viewDistance, deltaTime)

    this.updateSmoothFov()
    if (sizeChanged) {
      const size = this.renderer.getSize(new THREE.Vector2())
      this.camera.aspect = size.width / size.height
      this.camera.updateProjectionMatrix()
    }

    let entitiesRenderMs = 0

    // eslint-disable-next-line @typescript-eslint/non-nullable-type-assertion-style
    const cam =
      this.cameraGroupVr instanceof THREE.Group
        ? (this.cameraGroupVr.children.find(child => child instanceof THREE.PerspectiveCamera) as THREE.PerspectiveCamera)
        : this.camera
    this.applyPendingSectionUpdates()
    const camX = this.cameraWorldPos.x
    const camY = this.cameraWorldPos.y
    const camZ = this.cameraWorldPos.z
    this.chunkMeshManager.maybeRebase({ x: camX, y: camY, z: camZ })
    const renderOrigin = this.chunkMeshManager.getRenderOrigin()
    const globalBuffer = this.chunkMeshManager.globalBlockBuffer
    if (globalBuffer) {
      globalBuffer.setCameraOrigin(renderOrigin, camX, camY, camZ)
      globalBuffer.setDebugOverlay(this.displayOptions.inWorldRenderingConfig.enableDebugOverlay)
      globalBuffer.compactStep()
      if (globalBuffer.hasPendingUploads()) {
        globalBuffer.uploadDirtyRange()
      }
      globalBuffer.suppressThreeDraw()
    }
    const globalLegacyBuffer = this.chunkMeshManager.globalLegacyBuffer
    if (globalLegacyBuffer) {
      globalLegacyBuffer.setDebugOverlay(this.displayOptions.inWorldRenderingConfig.enableDebugOverlay)
      globalLegacyBuffer.compactStep()
      if (globalLegacyBuffer.hasPendingUploads()) {
        globalLegacyBuffer.uploadDirtyRange()
      }
      globalLegacyBuffer.suppressThreeDraw()
    }
    const globalLegacyBlendBuffer = this.chunkMeshManager.globalLegacyBlendBuffer
    let didBlendAllAttrUpload = false
    if (globalLegacyBlendBuffer) {
      globalLegacyBlendBuffer.setDebugOverlay(this.displayOptions.inWorldRenderingConfig.enableDebugOverlay)
      globalLegacyBlendBuffer.compactStep()
      if (globalLegacyBlendBuffer.hasPendingUploads()) {
        globalLegacyBlendBuffer.uploadDirtyRange()
        didBlendAllAttrUpload = true
      }
      globalLegacyBlendBuffer.suppressThreeDraw()
    }
    this.chunkMeshManager.markCullDirtyIfBufferStateChanged()
    this.chunkMeshManager.setLegacyCameraOrigin(camX, camY, camZ)
    this.chunkMeshManager.updateCullDirtyFromCamera(cam, camX, camY, camZ)
    const smartCull = this.isSmartCullEnabled()
    this.chunkMeshManager.notifySmartCullChanged(smartCull)
    this.chunkMeshManager.markCullDirtyIfFadeEnded()
    if (this.chunkMeshManager.cullDirty) {
      this.chunkMeshManager.updateSectionCullAndSort(cam, this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z, smartCull)
      this.chunkMeshManager.clearCullDirty()
    }
    this.chunkMeshManager.updateCaveCullingDebug(this.reactiveDebugParams.caveCullingDebug, smartCull)
    const entitiesStart = performance.now()
    this.entities.render()
    entitiesRenderMs = performance.now() - entitiesStart
    this.chunkMeshManager.sortVisibleBlendSections(camX, camY, camZ)
    if (!didBlendAllAttrUpload && globalLegacyBlendBuffer?.hasPendingIndexUploads()) {
      globalLegacyBlendBuffer.uploadDirtyIndexRange()
    }
    this.blockAnimations?.update(this.renderer, start, this.worldRendererConfig.animatedTextures)
    const postEffects = this.syncPostEffectSettings()
    this.blockEffects.setBlockEmission(needsBlockEmission(postEffects))
    this.blockEffects.setColorGrading(this.worldRendererConfig.colorGrading)
    this.syncSectionFade(start)
    this.shaderWarmup.update(this.renderer, this.scene, cam, this.material)
    if (this.postProcessing.begin(this.renderer, postEffects)) {
      this.renderer.render(this.scene, cam)
      this.postProcessing.afterWorld(this.renderer, this.updatePostFrameInfo(cam))
    } else {
      this.renderer.render(this.scene, cam)
    }

    if (
      this.displayOptions.inWorldRenderingConfig.showHand &&
      this.playerStateReactive.gameMode !== 'spectator' &&
      this.playerStateReactive.perspective === 'first_person' &&
      // !this.freeFlyMode &&
      !this.renderer.xr.isPresenting
    ) {
      this.holdingBlock.render(this.camera, this.renderer, this.ambientLight, this.directionalLight)
      this.holdingBlockLeft.render(this.camera, this.renderer, this.ambientLight, this.directionalLight)
    }

    for (const fountain of this.fountains) {
      if (this.sectionObjects[fountain.sectionId] && !this.sectionObjects[fountain.sectionId].foutain) {
        fountain.createParticles(this.sectionObjects[fountain.sectionId])
        this.sectionObjects[fountain.sectionId].foutain = true
      }
      fountain.render()
    }

    this.waypoints.render()
    this.fireworks.update()
    this.postProcessing.end(this.renderer)

    for (const onRender of this.onRender) {
      onRender(deltaTime)
    }
    const end = performance.now()
    const totalTime = end - start
    if (this.worldRendererConfig.autoLowerRenderDistance) {
      this.chunkMeshManager.recordRenderTime(totalTime)
    }
    this.renderTimeAvgCount++
    this.renderTimeAvg = (this.renderTimeAvg * (this.renderTimeAvgCount - 1) + totalTime) / this.renderTimeAvgCount
    this.renderTimeMax = Math.max(this.renderTimeMax, totalTime)

    this.performanceMonitor.onFrame({
      totalMs: totalTime,
      entitiesMs: entitiesRenderMs,
      loadedTextureCount: this.renderer.info.memory.textures,
      fps: this.lastFps
    })
  }

  private syncPostEffectSettings(): PostEffectSettings {
    const cfg = this.worldRendererConfig
    const s = this.postEffectSettings
    s.antialiasing = cfg.antialiasing
    s.bloom = cfg.bloom
    s.godRays = cfg.godRays
    s.vignette = cfg.vignette
    s.motionBlur = cfg.motionBlur
    return s
  }

  private updatePostFrameInfo(camera: THREE.PerspectiveCamera): PostFrameInfo {
    const cfg = this.worldRendererConfig
    const info = (this.postFrameInfo ??= {
      camera,
      cameraWorldPosition: { x: 0, y: 0, z: 0 },
      inWater: false,
      sunDirection: new THREE.Vector3(),
      sunStrength: 0
    })
    info.camera = camera
    const e = camera.matrixWorld.elements
    info.cameraWorldPosition.x = this.sceneOrigin.toWorldX(e[12]!)
    info.cameraWorldPosition.y = this.sceneOrigin.toWorldY(e[13]!)
    info.cameraWorldPosition.z = this.sceneOrigin.toWorldZ(e[14]!)
    info.inWater = this.playerStateReactive.inWater
    sunDirectionFromTime(this.timeOfTheDay, info.sunDirection)
    const hasSun = cfg.defaultSkybox && cfg.cardinalLight !== 'nether'
    info.sunStrength = hasSun ? sunShadowStrength(info.sunDirection.y) : 0
    if (cfg.vignette) {
      const light = this.getLightingDebugInfo(info.cameraWorldPosition.x, info.cameraWorldPosition.y, info.cameraWorldPosition.z)
      info.eyeLight = rawLightAtEyes(light.block, light.sky, hasSun ? calculateSkyLightSimple(this.timeOfTheDay) : 15)
    }
    return info
  }

  /** New sections fade in (vanilla chunk fade) or, with the futuristic reveal, show their edges first. See shaders/sectionFadeGlsl.ts. */
  private syncSectionFade(nowMs: number): void {
    const cfg = this.worldRendererConfig
    const scifi = cfg.futuristicReveal === true
    this.blockEffects.setSectionFade(scifi ? 'scifi' : 'fade', scifi ? FUTURISTIC_REVEAL_SECONDS : (cfg.chunkFadeMs ?? 0) / 1000)
    if (this.blockEffects.getSectionFadeMode() === 'off') return
    this.blockEffects.setSectionFadeWorldMinY(this.worldSizeParams.minY)
    this.blockEffects.updateSectionFade(nowMs)
  }

  renderHead(position: Vec3, rotation: number, isWall: boolean, blockEntity) {
    let textureData: string
    if (blockEntity.SkullOwner) {
      textureData = blockEntity.SkullOwner.Properties?.textures?.[0]?.Value
    } else {
      textureData = blockEntity.profile?.properties?.find(p => p.name === 'textures')?.value
    }
    if (!textureData) return

    try {
      const decodedData = JSON.parse(Buffer.from(textureData, 'base64').toString())
      let skinUrl = decodedData.textures?.SKIN?.url
      const { skinTexturesProxy } = this.worldRendererConfig
      if (skinTexturesProxy) {
        skinUrl = skinUrl?.replace('http://textures.minecraft.net/', skinTexturesProxy).replace('https://textures.minecraft.net/', skinTexturesProxy)
      }

      const mesh = getMesh(this, skinUrl, armorModel.head as any)
      const group = new THREE.Group()
      if (isWall) {
        mesh.position.set(0, 0.3125, 0.3125)
      }
      // move head model down as armor have a different offset than blocks
      mesh.position.y -= 23 / 16
      group.add(mesh)
      group.rotation.set(0, -THREE.MathUtils.degToRad(rotation * (isWall ? 90 : 45 / 2)), 0)
      group.scale.set(0.8, 0.8, 0.8)
      // static: the group's matrix is computed once (and again when the scene origin moves), not composed every frame
      group.matrixAutoUpdate = false
      this.sceneOrigin.track(group, { updateMatrix: true })
      group.position.set(position.x + 0.5, position.y + 0.045, position.z + 0.5)
      return group
    } catch (err) {
      console.error('Error decoding player texture:', err)
    }
  }

  lightUpdate(chunkX: number, chunkZ: number) {
    const sectionHeight = this.getSectionHeight()
    for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += sectionHeight) {
      this.setSectionDirty(new Vec3(chunkX, y, chunkZ))
    }
  }

  rerenderAllChunks() {
    // todo not clear what to do with loading chunks
    for (const key of Object.keys(this.sectionObjects)) {
      const [x, y, z] = key.split(',').map(Number)
      this.setSectionDirty(new Vec3(x, y, z))
    }
  }

  updateShowChunksBorder(value: boolean) {
    // Lazily create helpers on the first toggle (they are not created upfront
    // for sections streamed in while the option was off).
    this.chunkMeshManager.updateAllBoxHelpers(value)
  }

  resetWorld() {
    super.resetWorld()

    this.pendingSectionUpdates.clear()
    this.pendingSectionBufferStartTimes.clear()
    this.chunkMeshManager.dispose()
    this.chunkMeshManager = new ChunkMeshManager(this, this.scene, this.material, this.worldSizeParams.worldHeight, this.viewDistance)

    // Clean up debug objects
    if (this.debugRaycastHelper) {
      this.realScene.remove(this.debugRaycastHelper)
      this.debugRaycastHelper = undefined
    }
    if (this.debugHitPoint) {
      this.realScene.remove(this.debugHitPoint)
      this.debugHitPoint = undefined
    }
  }

  getLoadedChunksRelative(pos: Vec3, includeY = false) {
    const [currentX, currentY, currentZ] = sectionPos(pos)
    return Object.fromEntries(
      Object.entries(this.sectionObjects).map(([key, o]) => {
        const [xRaw, yRaw, zRaw] = key.split(',').map(Number)
        const [x, y, z] = sectionPos({ x: xRaw, y: yRaw, z: zRaw })
        const setKey = includeY ? `${x - currentX},${y - currentY},${z - currentZ}` : `${x - currentX},${z - currentZ}`
        return [setKey, o]
      })
    )
  }

  readdChunks() {
    for (const key of Object.keys(this.sectionObjects)) {
      this.scene.remove(this.sectionObjects[key])
    }
    setTimeout(() => {
      for (const key of Object.keys(this.sectionObjects)) {
        this.scene.add(this.sectionObjects[key])
      }
    }, 500)
  }

  disableUpdates(children = this.scene.children) {
    for (const child of children) {
      child.matrixWorldNeedsUpdate = false
      this.disableUpdates(child.children ?? [])
    }
  }

  removeColumn(x, z, opts?: { preserveClientLight?: boolean }) {
    super.removeColumn(x, z, opts)

    this.clearPendingSectionUpdatesForChunk(x, z)
    this.chunkMeshManager.unregisterColumnOcclusionGrid(x, z, this.worldMinYRender, this.worldMaxYRender, this.getSectionHeight())
    this.chunkMeshManager.onChunkRemovedFromGate(`${x},${z}`)
    // when the column comes back it fades in again
    this.blockEffects.sectionFade?.columnForgotten(x, z)
  }

  override updateViewerPosition(pos: Vec3) {
    super.updateViewerPosition(pos)
    if (this.chunkMeshManager.pendingNearReveal.size > 0) {
      this.chunkMeshManager.tryRevealPending()
    }
  }

  protected onViewerChunkPositionChanged(): void {
    this.chunkMeshManager.tryRevealPending()
  }

  setSectionDirty(...args: Parameters<WorldRendererCommon['setSectionDirty']>) {
    super.setSectionDirty(...args)
  }

  static getRendererInfo(renderer: THREE.WebGLRenderer) {
    try {
      const gl = renderer.getContext()
      return `${gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')!.UNMASKED_RENDERER_WEBGL)}`
    } catch (err) {
      console.warn('Failed to get renderer info', err)
    }
  }

  worldStop() {
    this.media.onWorldStop()
  }

  destroy(): void {
    this.performanceMonitor?.reset()
    this.pendingSectionUpdates.clear()
    this.pendingSectionBufferStartTimes.clear()
    this.chunkMeshManager.dispose()
    this.blockAnimations?.dispose()
    this.disposeModules()
    this.blockEffects.dispose()
    this.postProcessing.dispose()
    this.shaderWarmup.dispose()
    this.fireworksLegacy.destroy()
    super.destroy()
    this.skyboxRenderer.dispose()
    this.fireworks.dispose()
  }

  shouldObjectVisible(object: THREE.Object3D): boolean {
    // Get chunk coordinates - use world coords from userData if available, otherwise convert from scene coords
    const CHUNK_SIZE = 16
    const sectionHeight = this.getSectionHeight()
    let worldX: number, worldY: number, worldZ: number
    const wp = this.sceneOrigin.getWorldPosition(object)
    if (wp) {
      worldX = wp.x
      worldY = wp.y
      worldZ = wp.z
    } else {
      // Fallback for untracked objects: convert scene coords back to world
      worldX = this.sceneOrigin.toWorldX(object.position.x)
      worldY = this.sceneOrigin.toWorldY(object.position.y)
      worldZ = this.sceneOrigin.toWorldZ(object.position.z)
    }
    const chunkX = Math.floor(worldX / CHUNK_SIZE) * CHUNK_SIZE
    const chunkZ = Math.floor(worldZ / CHUNK_SIZE) * CHUNK_SIZE
    const sectionY = Math.floor(worldY / sectionHeight) * sectionHeight

    const chunkKey = `${chunkX},${chunkZ}`
    const sectionKey = `${chunkX},${sectionY},${chunkZ}`

    return !!this.finishedChunks[chunkKey] || !!this.sectionObjects[sectionKey]
  }

  handleUserClick(button: 'left' | 'right') {
    this.media.handleUserClick(button)
  }

  updateSectionOffsets() {
    const currentTime = performance.now()
    for (const [key, anim] of Object.entries(this.sectionsOffsetsAnimations)) {
      const timeDelta = (currentTime - anim.time) / 1000 // Convert to seconds
      anim.time = currentTime

      // Update offsets based on speed and time delta
      anim.currentOffsetX += anim.speedX * timeDelta
      anim.currentOffsetY += anim.speedY * timeDelta
      anim.currentOffsetZ += anim.speedZ * timeDelta

      // Apply limits if they exist
      if (anim.limitX !== undefined) {
        if (anim.speedX > 0) {
          anim.currentOffsetX = Math.min(anim.currentOffsetX, anim.limitX)
        } else {
          anim.currentOffsetX = Math.max(anim.currentOffsetX, anim.limitX)
        }
      }
      if (anim.limitY !== undefined) {
        if (anim.speedY > 0) {
          anim.currentOffsetY = Math.min(anim.currentOffsetY, anim.limitY)
        } else {
          anim.currentOffsetY = Math.max(anim.currentOffsetY, anim.limitY)
        }
      }
      if (anim.limitZ !== undefined) {
        if (anim.speedZ > 0) {
          anim.currentOffsetZ = Math.min(anim.currentOffsetZ, anim.limitZ)
        } else {
          anim.currentOffsetZ = Math.max(anim.currentOffsetZ, anim.limitZ)
        }
      }

      // Apply the offset to the section object (compose with camera-relative base position)
      const section = this.sectionObjects[key]
      if (section) {
        section.position.set(anim.currentOffsetX, anim.currentOffsetY, anim.currentOffsetZ)
        section.updateMatrix()
      }
    }
  }

  reloadWorld() {
    this.entities.reloadEntities()
  }
}
