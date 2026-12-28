/**
 * `WorldRendererCommon` implementation for the WebGPU backend.
 *
 * Extending `WorldRendererCommon` inherits chunk loading, mesher worker management, view distance,
 * player state, the light coordinator and the whole `worldView` connection, so only the
 * WebGPU-specific members live here: installing mesher output into the GPU buffers, the camera and
 * the per-frame uniforms (sky level, fog).
 *
 * Entities and positional sound are the three.js modules (`Entities`, `ThreeJsSound`, `CameraShake`)
 * running on this renderer: `three` and `three/webgpu` share one core, so their objects go into
 * the WebGPU scene as they are and WebGPURenderer draws their standard materials. This class
 * provides the few world renderer members they read (`EntitiesHost` and friends).
 *
 * `outputFormat` is deliberately `'threeJs'`, not `'webgpu'`: `GlobalLegacyBufferGPU` consumes the
 * threeJs shape (positions / colors / skyLights / blockLights / uvs / indices) and the shader-cube
 * words are identical either way.
 */

import * as THREE from 'three/webgpu'
import { Vec3 } from 'vec3'

import { WorldRendererCommon } from '../lib/worldrendererCommon'
import type { GraphicsInitOptions, DisplayWorldOptions } from '../graphicsBackend'
import type { UpdateCameraOptions } from '../graphicsBackend/types'
import { getCameraMovementTweenDurationMs, shouldRestartCameraPositionTween, type CameraMovementMode } from '../three/entity/interpolationPolicy'
import { resolveEntityHeadPose } from '../three/entity/entityHeadPose'
import type { MesherGeometryOutput } from '../mesher-shared/shared'
import { calculateSkyLightSimple } from '../lib/skyLight'
import { DEFAULT_LIGHTMAP_PARAMS } from '../lib/blockEntityLighting'
import { sectionTrace, noteInstalledSignature } from '../lib/sectionTrace'
import { selectReadySectionFlushes } from '../lighting/versioning/pendingSectionFlush'
import { EntityLightController } from '../lighting/entity/entityLightController'
import { SceneOrigin } from '../three/sceneOrigin'
import { CameraShake } from '../three/cameraShake'
import { SmoothFov } from '../three/smoothFov'
import { createSceneFogNode } from './shaders/fogNode'
import { placeThirdPersonCamera, resetThirdPersonCamera, thirdPersonDistance } from '../three/thirdPersonCamera'
import { CursorBlock } from '../three/world/cursorBlock'
import { SectionBorders } from '../three/world/sectionBorder'
import { cursorLinesWebGPU } from './cursorLinesGPU'
import { createFireworkLookGPU } from './fireworksGPU'
import { FireworksManager } from '../three/fireworks'
import { WaypointsRenderer } from '../three/waypoints'
import { ThreeJsMedia } from '../three/threeJsMedia'
import { Entities } from '../three/entities'
import { DEFAULT_TEMPERATURE, SkyboxRenderer } from '../three/skyboxRenderer'
import { RendererModules, type ModuleHost } from '../three/rendererModuleSystem'
import { SHARED_MODULES } from '../three/modules/index'
import { skyMaterialsWebGPU } from './shaders/skyMaterialsGPU'
import { ThreeJsSound } from '../three/threeJsSound'
import { createHoldingBlock } from '../three/holdingBlockFactory'
import type { IHoldingBlock } from '../three/holdingBlockTypes'
import { getItemUv } from '../three/appShared'
import { loadThreeJsTextureFromBitmap } from '../three/threeJsUtils'
import { animateBlocksAtlas, type AnimatedBlockTextures } from '../three/blockAnimations'
import { createPostFrameInfo, POST_EFFECTS_OFF, updatePostFrameInfo, type PostEffectSettings, type PostFrameInfo } from '../three/postFrame'
import { createAtlasFrameWriter } from './atlasFrameWriter'
import { PostProcessingGPU } from './postProcessingGPU'
import type { ItemSpecificContextProperties } from '../playerState/types'
import { DocumentRendererGPU, type FrameStats } from './documentRendererGPU'
import { FarLandLayer } from './farLand/farLandLayer'
import type { GlobalLegacyBufferGPU, LegacySectionGeometry } from './globalLegacyBufferGPU'

type GeometryMessage = {
  type: string
  key: string
  geometry?: MesherGeometryOutput
  geometryId?: number
  unchanged?: boolean
  sameAs?: number
  /** The worker marks re-meshes caused by a block change (dig / place). */
  urgent?: boolean
}

type PendingSectionUpdate = GeometryMessage & { geometry: MesherGeometryOutput }

/** Section indices (world block coords / 16) from the "x,y,z" section key. */
function sectionIndices(key: string): [number, number, number] {
  const [x = 0, y = 0, z = 0] = key.split(',').map(Number)
  return [Math.floor(x / 16), Math.floor(y / 16), Math.floor(z / 16)]
}

/** The worker may hand back plain arrays; the GPU buffers need typed arrays. */
const asF32 = (value: ArrayLike<number> | Float32Array | undefined): Float32Array =>
  value === undefined ? new Float32Array(0) : value instanceof Float32Array ? value : Float32Array.from(value)

/** Opaque legacy geometry sits on the geometry itself, blended geometry under `blend`. */
function quadGeometry(
  geo: Pick<MesherGeometryOutput, 'positions' | 'colors' | 'skyLights' | 'blockLights' | 'uvs' | 'indices'> | undefined
): LegacySectionGeometry | undefined {
  if (!geo?.indices?.length || !geo.positions?.length) return undefined
  return {
    positions: asF32(geo.positions),
    colors: asF32(geo.colors),
    skyLights: asF32(geo.skyLights),
    blockLights: asF32(geo.blockLights),
    uvs: asF32(geo.uvs),
    indices: geo.indices instanceof Uint32Array || geo.indices instanceof Uint16Array ? geo.indices : Uint32Array.from(geo.indices)
  }
}

function feedQuadBuffer(
  buffer: GlobalLegacyBufferGPU | undefined,
  key: string,
  geo: LegacySectionGeometry | undefined,
  sx: number,
  sy: number,
  sz: number
): void {
  if (!buffer) return
  if (!geo) {
    buffer.removeSection(key)
    return
  }
  if (!buffer.addSection(key, geo, sx, sy, sz)) buffer.removeSection(key)
}

/** Physically based lights since three r155: the WebGL renderer scales its legacy intensities by π, same here. */
const LEGACY_TO_PHYSICAL_LIGHT = Math.PI

export class WorldRendererWebGPU extends WorldRendererCommon {
  outputFormat = 'threeJs' as const

  readonly cameraWorldPos = new Vec3(0, 0, 0)
  private readonly _sectionOriginRel = new THREE.Vector3()
  private readonly _originDelta = new THREE.Vector3()
  private readonly _cameraOriginFrac = new THREE.Vector3()

  // --- what the three.js entity, sound and camera modules read (see EntitiesHost) ---
  /** The WebGPU scene: world passes, entities, the camera rig. Scene coordinates are relative to `sceneOrigin` (the camera). */
  readonly scene: THREE.Scene
  readonly sceneOrigin: SceneOrigin
  /** Yaw, pitch and roll go on the container (CameraShake); view bobbing and the third-person offset on the camera inside it. */
  readonly cameraContainer = new THREE.Object3D()
  /** Set during a VR session: the head looks around, the game only turns the player (`CameraShake`). */
  cameraGroupVr: THREE.Object3D | undefined = undefined
  readonly cameraShake: CameraShake
  /** Per-frame callbacks (CameraShake), called with the frame time in seconds. */
  readonly onRender: Array<(deltaTime: number) => void> = []
  /** Block models of held items and item frames: vertex colours over the blocks atlas, like the WebGL renderer's world material. */
  readonly material = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, alphaTest: 0.1 })
  itemsTexture!: THREE.Texture
  readonly entityLightController: EntityLightController
  readonly entities: Entities
  /** First-person hand / held item, main and off hand (drawn after the world, over a cleared depth buffer). */
  holdingBlock: IHoldingBlock
  holdingBlockLeft: IHoldingBlock
  /** Outline of the block looked at and the cracks on the one being dug. */
  readonly cursorBlock: CursorBlock
  /** Sky colours, background and fog (the fog also goes to the world passes). */
  readonly skyboxRenderer: SkyboxRenderer
  readonly skyMaterials = skyMaterialsWebGPU
  /** Sun, moon, stars, clouds, rain, view bobbing, block break particles. */
  private readonly modules: RendererModules<ModuleHost>
  private readonly sectionBorders: SectionBorders
  readonly waypoints: WaypointsRenderer
  readonly fireworks: FireworksManager
  /** Videos and images placed in the world. */
  readonly media: ThreeJsMedia
  /** Coloured columns beyond the render distance (`farLandDistance`). */
  readonly farLand: FarLandLayer
  /** Behind the farthest land: hills in front of the sun hide it. */
  readonly skyBodyScale = 30
  readonly ambientLight = new THREE.AmbientLight(0xcc_cc_cc, LEGACY_TO_PHYSICAL_LIGHT)
  readonly directionalLight = new THREE.DirectionalLight(0xff_ff_ff, 0.5 * LEGACY_TO_PHYSICAL_LIGHT)
  private skyLevel = 1
  private lastRenderTime = 0
  private readonly smoothFov = new SmoothFov()
  private blockAnimations: AnimatedBlockTextures | undefined
  private readonly atlasFrames: ReturnType<typeof createAtlasFrameWriter>
  private readonly postProcessing: PostProcessingGPU
  private readonly postEffects: PostEffectSettings = { ...POST_EFFECTS_OFF }
  private readonly postFrameInfo: PostFrameInfo
  private readonly _cameraPos = new THREE.Vector3()
  private readonly _cameraOffset = new THREE.Vector3()

  constructor(
    public documentRenderer: DocumentRendererGPU,
    public initOptions: GraphicsInitOptions,
    public displayOptions: DisplayWorldOptions
  ) {
    if (!displayOptions.resourcesManager) throw new Error('resourcesManager is required in displayOptions')
    super(displayOptions.resourcesManager, displayOptions, initOptions)

    displayOptions.rendererState.renderer = this.documentRenderer.support?.supported
      ? `WebGPU (${this.documentRenderer.support.adapterInfo.vendor} ${this.documentRenderer.support.adapterInfo.architecture})`
      : 'WebGPU'

    this.scene = this.documentRenderer.scene
    this.atlasFrames = createAtlasFrameWriter(this.documentRenderer.renderer)
    this.postProcessing = new PostProcessingGPU(this.documentRenderer.renderer)
    this.postFrameInfo = createPostFrameInfo(this.documentRenderer.camera)
    this.scene.background = new THREE.Color(this.initOptions.config.sceneBackground)
    this.sceneOrigin = new SceneOrigin(this.scene)
    this.cameraContainer.add(this.documentRenderer.camera)
    this.scene.add(this.cameraContainer)
    this.scene.add(this.ambientLight)
    this.directionalLight.position.set(1, 1, 0.5).normalize()
    this.scene.add(this.directionalLight)

    // before CameraShake: view bobbing has to be computed before it is applied
    this.modules = new RendererModules<ModuleHost>(this, this.onRender, SHARED_MODULES)
    this.skyboxRenderer = new SkyboxRenderer(this.scene, false, null)
    this.cameraShake = new CameraShake(this, this.onRender)
    this.cursorBlock = new CursorBlock(this, cursorLinesWebGPU)
    this.sectionBorders = new SectionBorders(this.scene, this.sceneOrigin)
    this.waypoints = new WaypointsRenderer(this)
    this.farLand = new FarLandLayer(this)
    this.fireworks = new FireworksManager(this.scene, this.sceneOrigin, { look: createFireworkLookGPU() })
    this.entityLightController = new EntityLightController({
      getLight: (x, y, z) => this.rendererLightCache.getLight(x, y, z),
      getSkyLevel: () => this.skyLevel,
      getLightmapParams: () => DEFAULT_LIGHTMAP_PARAMS,
      getColumnRevision: (cx, cz) => this.rendererLightCache.getColumnRevision(cx, cz),
      getGlobalRevision: () => this.rendererLightCache.getGlobalRevision(),
      lightingEnabled: () => this.worldRendererConfig.enableLighting !== false && this.worldRendererConfig.enableEntityLighting !== false
    })
    this.entities = new Entities(this, (globalThis as any).mcData)
    this.soundSystem = new ThreeJsSound(this)
    this.media = new ThreeJsMedia(this)
    this.onWorldSwitched.push(() => {
      this.waypoints.clear()
      this.fireworks.clear()
    })
    this.holdingBlock = createHoldingBlock(this)
    this.holdingBlockLeft = createHoldingBlock(this, true)
    let currentHandRenderer = this.displayOptions.inWorldRenderingConfig.handRenderer
    this.onReactiveConfigUpdated('handRenderer', value => {
      if (value === currentHandRenderer) return
      currentHandRenderer = value
      this.replaceHands()
    })

    this.applyShading()
    this.onReactiveConfigUpdated('shadingTheme', () => this.applyShading())
    this.onReactiveConfigUpdated('cardinalLight', () => this.applyShading())
    this.syncSkyLevelFromTime(this.timeOfTheDay)
    this.modules.updateFromConfig()
    void this.init()
  }

  override watchReactiveConfig(): void {
    super.watchReactiveConfig()
    this.valtioUnsubs.push(
      this.onReactiveConfigUpdated('defaultSkybox', value => this.skyboxRenderer.updateDefaultSkybox(value)),
      this.onReactiveConfigUpdated('showChunkBorders', value => this.updateShowChunksBorder(value)),
      this.onReactiveConfigUpdated('*' as any, () => this.modules.updateFromConfig())
    )
  }

  /** Block break and item particles; undefined modules are simply not there. */
  getModule<T = any>(moduleId: string): T | undefined {
    return this.modules.get<T>(moduleId)
  }

  setRain(enabled: boolean): void {
    this.worldRendererConfig.isRaining = enabled
    this.modules.toggle('rain', enabled)
  }

  protected override anyModuleRequiresHeightmap(): boolean {
    return this.modules.requiresHeightmap
  }

  moonPhaseUpdated(phase: number): void {
    this.modules.updateMoonPhase(phase)
  }

  biomeUpdated(biome: { temperature?: number } | undefined): void {
    if (biome?.temperature !== undefined) this.skyboxRenderer.updateTemperature(biome.temperature)
  }

  biomeReset(): void {
    this.skyboxRenderer.updateTemperature(DEFAULT_TEMPERATURE)
  }

  /** 16 bytes per face instead of 168: leaves and grass blocks are most of a forest's non-cube geometry. */
  protected override isShaderCubeCutoutEnabled(): boolean {
    return this.isShaderCubeBlocksEnabled()
  }

  get renderer(): THREE.WebGPURenderer {
    return this.documentRenderer.renderer
  }

  get camera(): THREE.PerspectiveCamera {
    return this.documentRenderer.camera
  }

  get cameraObject(): THREE.Object3D {
    return this.cameraGroupVr ?? this.cameraContainer
  }

  getCameraPosition(target?: THREE.Vector3): THREE.Vector3 {
    return (target ?? this._cameraPos).set(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)
  }

  getItemRenderData(item: Record<string, any>, specificProps: ItemSpecificContextProperties) {
    return getItemUv(item, specificProps, this.resourcesManager, this.playerStateReactive)
  }

  /** Entities farther than the near ring show only over terrain that is meshed (no mobs floating over unloaded holes). */
  shouldObjectVisible(object: THREE.Object3D): boolean {
    const world = this.sceneOrigin.getWorldPosition(object) ?? {
      x: this.sceneOrigin.toWorldX(object.position.x),
      y: this.sceneOrigin.toWorldY(object.position.y),
      z: this.sceneOrigin.toWorldZ(object.position.z)
    }
    return !!this.finishedChunks[`${Math.floor(world.x / 16) * 16},${Math.floor(world.z / 16) * 16}`]
  }

  /** Section occlusion ("Smart Cull"); off in spectator, like the WebGL renderer. */
  isSmartCullEnabled(): boolean {
    return this.worldRendererConfig.smartCull === true && this.playerStateReactive.gameMode !== 'spectator' && this.getSectionHeight() === 16
  }

  /** Entity visibility gate, same rule as the WebGL renderer: its section is meshed and the camera can see into it. */
  isPositionOcclusionVisible(worldX: number, worldY: number, worldZ: number): boolean {
    if (worldY < this.worldSizeParams.minY || worldY >= this.worldMaxYRender) return true
    const [sx, sy, sz] = [Math.floor(worldX / 16), Math.floor(worldY / 16), Math.floor(worldZ / 16)]
    const { occlusion } = this.documentRenderer
    if (occlusion.hasColumn(sx, sz) && !this.finishedSections[`${sx * 16},${sy * 16},${sz * 16}`]) return false
    return !this.isSmartCullEnabled() || !occlusion.usable || occlusion.isVisible(sx, sy, sz)
  }

  override addColumn(x: number, z: number, chunk: any, isLightUpdate: boolean): void {
    if (!this.active) return
    super.addColumn(x, z, chunk, isLightUpdate)
    const { occlusion } = this.documentRenderer
    // the whole world height, clipped bottom included: a changed clip setting must not drop the loaded columns
    const { minY, worldHeight } = this.worldSizeParams
    occlusion.configure(Math.floor(minY / 16), Math.ceil(worldHeight / 16))
    occlusion.addColumn(Math.floor(x / 16), Math.floor(z / 16))
  }

  /** Atlases for entity item / block models. The world shaders keep sampling the atlas the backend started with, shared while it is the same. */
  override async updateAssetsData(): Promise<void> {
    const resources = this.resourcesManager.currentResources
    if (resources?.blocksAtlasImage) {
      const worldAtlas = this.documentRenderer.atlas
      const previous = this.material.map
      let blocks = worldAtlas
      if (worldAtlas.image !== resources.blocksAtlasImage) {
        blocks = loadThreeJsTextureFromBitmap(resources.blocksAtlasImage)
        blocks.flipY = false
        blocks.generateMipmaps = false
        blocks.needsUpdate = true
      }
      this.material.map = blocks
      this.material.needsUpdate = true
      if (previous !== worldAtlas) previous?.dispose()
      this.blockAnimations?.dispose()
      this.blockAnimations = animateBlocksAtlas(blocks, resources)
    }
    if (resources?.itemsAtlasImage) {
      const previous = this.itemsTexture as THREE.Texture | undefined
      const items = loadThreeJsTextureFromBitmap(resources.itemsAtlasImage)
      items.flipY = false
      items.needsUpdate = true
      this.itemsTexture = items
      previous?.dispose()
    }
    await super.updateAssetsData()
    // held items are cut from the atlases above
    this.readyHand(this.holdingBlock)
    this.readyHand(this.holdingBlockLeft)
  }

  override updateEntity(e: any, isPosUpdate = false): void {
    const headPose = resolveEntityHeadPose(e)
    const overrides = { rotation: { head: { x: headPose.pitch, y: headPose.headYaw, z: 0 } } }
    if (isPosUpdate) {
      this.entities.updateEntityPosition(e, false, overrides, e.headRotationOnly === true)
    } else {
      this.entities.update(e, overrides)
    }
  }

  updatePlayerEntity(e: any): void {
    this.entities.handlePlayerEntity(e)
  }

  changeHandSwingingState(isAnimationPlaying: boolean, isLeft = false): void {
    const hand = isLeft ? this.holdingBlockLeft : this.holdingBlock
    if (isAnimationPlaying) hand.startSwing()
    else hand.stopSwing()
  }

  /** Hand renderer switched in the settings (vanilla / legacy): new hands, ready at once if the old ones were. */
  private replaceHands(): void {
    const wasReady = this.holdingBlock.ready
    const wasReadyLeft = this.holdingBlockLeft.ready
    this.holdingBlock.dispose()
    this.holdingBlockLeft.dispose()
    this.holdingBlock = createHoldingBlock(this)
    this.holdingBlockLeft = createHoldingBlock(this, true)
    if (wasReady) this.readyHand(this.holdingBlock)
    if (wasReadyLeft) this.readyHand(this.holdingBlockLeft)
  }

  private readyHand(hand: IHoldingBlock): void {
    hand.ready = true
    hand.updateItem()
  }

  override watchReactivePlayerState(): void {
    super.watchReactivePlayerState()
    const updateWater = () => this.skyboxRenderer.updateWaterState(this.playerStateReactive.inWater, this.playerStateReactive.waterBreathing)
    this.valtioUnsubs.push(
      this.onReactivePlayerStateUpdated('inWater', updateWater),
      this.onReactivePlayerStateUpdated('waterBreathing', updateWater),
      this.onReactivePlayerStateUpdated('ambientLight', value => {
        if (value) this.ambientLight.intensity = value * LEGACY_TO_PHYSICAL_LIGHT
      }),
      this.onReactivePlayerStateUpdated('directionalLight', value => {
        if (value) this.directionalLight.intensity = value * LEGACY_TO_PHYSICAL_LIGHT
      }),
      this.onReactivePlayerStateUpdated('lookingAtBlock', value => {
        this.cursorBlock.setHighlightCursorBlock(value ? new Vec3(value.x, value.y, value.z) : null, value?.shapes)
      }),
      this.onReactivePlayerStateUpdated('diggingBlock', value => {
        this.cursorBlock.updateBreakAnimation(value, value?.stage ?? null, value?.mergedShape)
      }),
      this.onReactivePlayerStateUpdated('perspective', () => {
        const { yaw, pitch } = this.cameraShake.getBaseRotation()
        this.updateCamera(null, yaw, pitch)
      })
    )
  }

  private renderHands(): void {
    const config = this.displayOptions.inWorldRenderingConfig
    if (!config.showHand || this.playerStateReactive.gameMode === 'spectator' || this.playerStateReactive.perspective !== 'first_person') return
    const { renderer } = this.documentRenderer
    this.holdingBlock.render(this.camera, renderer, this.ambientLight, this.directionalLight)
    this.holdingBlockLeft.render(this.camera, renderer, this.ambientLight, this.directionalLight)
  }

  /**
   * Re-meshes of sections already on screen wait here and go in as face-adjacent groups, with the
   * WebGL renderer's policy (`pendingSectionFlush.ts`): a dug block's section installed before its
   * neighbour's shows the sky through the hole for a few frames. New terrain is installed at once.
   */
  private readonly pendingSectionUpdates = new Map<string, PendingSectionUpdate>()
  private readonly pendingSectionBufferStartTimes = new Map<string, number>()
  private static readonly MAX_SECTION_UPDATE_BUFFER_MS = 500

  handleWorkerMessage(data: GeometryMessage): void {
    if (data.type !== 'geometry') return
    const { key } = data
    const [x, , z] = key.split(',')
    if (!this.loadedChunks[`${x},${z}`] || !this.active) {
      this.dropPendingSection(key)
      return
    }

    const decision = this.lightCoordinator.evaluateOwnerGeometry(data as any)
    if (!decision.accepted || data.geometry?.hadErrors) {
      const expectLaterFinished = !decision.accepted && this.lightCoordinator.isSessionLive()
      this.lightCoordinator.noteRejectedOwnerGeometry(key, undefined, { expectLaterFinished })
      return
    }
    this.lightCoordinator.acknowledgeAcceptedTopology(data as any)
    if (decision.keepCovering) this.lightCoordinator.maybeDispatchCoveringRemesh(key)

    if (data.unchanged) {
      // Same mesh as the one installed; ask for the full one only when what is shown is not it.
      if (this.installedGeometryIds.get(key) !== data.sameAs || this.pendingSectionUpdates.has(key)) this.requestFullGeometry(key)
      return
    }

    const geometry = data.geometry
    if (!geometry) return
    if (this.hasSectionOnScreen(key) || this.pendingSectionUpdates.has(key)) {
      this.pendingSectionUpdates.set(key, data as PendingSectionUpdate)
      // first arrival sets the deadline: repeated re-meshes must not postpone it
      if (!this.pendingSectionBufferStartTimes.has(key)) this.pendingSectionBufferStartTimes.set(key, performance.now())
      return
    }
    this.noteInstalledGeometry(key, data.geometryId, geometry)
    this.installSection(key, geometry)
  }

  private noteInstalledGeometry(key: string, geometryId: number | undefined, geometry: MesherGeometryOutput): void {
    if (sectionTrace.enabled) noteInstalledSignature(key, geometry as unknown as Parameters<typeof noteInstalledSignature>[1])
    if (typeof geometryId === 'number') this.installedGeometryIds.set(key, geometryId)
    else this.installedGeometryIds.delete(key)
  }

  private hasSectionOnScreen(key: string): boolean {
    return this.documentRenderer.hasSection(key)
  }

  private dropPendingSection(key: string): void {
    this.pendingSectionUpdates.delete(key)
    this.pendingSectionBufferStartTimes.delete(key)
  }

  private clearPendingSectionUpdates(): void {
    // also reached from the base constructor (resetWorld), before these fields exist
    this.pendingSectionUpdates?.clear()
    this.pendingSectionBufferStartTimes?.clear()
  }

  /** Installs the buffered groups that are complete or past the deadline (once per frame, before the draw). */
  private applyPendingSectionUpdates(): void {
    if (this.pendingSectionUpdates.size === 0) return
    const ready = selectReadySectionFlushes({
      pendingKeys: this.pendingSectionUpdates.keys(),
      startedAt: key => this.pendingSectionBufferStartTimes.get(key),
      now: performance.now(),
      maxBufferMs: WorldRendererWebGPU.MAX_SECTION_UPDATE_BUFFER_MS,
      sectionHeight: this.getSectionHeight(),
      isOutstanding: key => this.sectionsWaiting.has(key) && !this.pendingSectionUpdates.has(key),
      ...(this.lightCoordinator.isSessionLive()
        ? {
            isTopologyOutstanding: (key: string) => this.lightCoordinator.pendingTopologyBySection.has(key) && !this.pendingSectionUpdates.has(key)
          }
        : {}),
      hasSectionObject: key => this.hasSectionOnScreen(key),
      isBlockChanged: key => this.blockChangedSections.has(key),
      isBlockChangeUpdate: key => !!this.pendingSectionUpdates.get(key)?.urgent
    })
    if (ready.length === 0) return

    const late = ready.find(item => item.missingBlockChangeNeighbors)
    if (late) {
      console.warn(
        `[renderer] block change at ${late.key} installed after ${WorldRendererWebGPU.MAX_SECTION_UPDATE_BUFFER_MS} ms without its neighbour(s), a hole may show until they arrive:`,
        Object.fromEntries(late.missingBlockChangeNeighbors!.map(key => [key, this.describeSectionPipeline(key)]))
      )
    }

    for (const { key } of ready) {
      const update = this.pendingSectionUpdates.get(key)!
      this.dropPendingSection(key)
      const [x, , z] = key.split(',')
      if (!this.loadedChunks[`${x},${z}`] || !this.active) {
        this.installedGeometryIds.delete(key)
        continue
      }
      // light versions may have moved on while it waited: the same re-check as the WebGL renderer
      const decision = this.lightCoordinator.evaluateOwnerGeometry(update as any)
      if (!decision.accepted || update.geometry.hadErrors) {
        this.lightCoordinator.noteRejectedOwnerGeometry(key, undefined, { expectLaterFinished: false })
        continue
      }
      this.lightCoordinator.acknowledgeAcceptedTopology(update as any)
      if (decision.keepCovering) this.lightCoordinator.maybeDispatchCoveringRemesh(key)
      this.noteInstalledGeometry(key, update.geometryId, update.geometry)
      this.installSection(key, update.geometry)
    }
  }

  private installSection(key: string, geometry: MesherGeometryOutput): void {
    const [sx, sy, sz] = sectionIndices(key)
    const { legacy, blend, fade } = this.documentRenderer
    const wasOnScreen = this.hasSectionOnScreen(key)

    this.documentRenderer.occlusion.setSection(sx, sy, sz, geometry.visibilitySet)

    const cubes = geometry.shaderCubes
    if (cubes && cubes.count > 0) this.documentRenderer.installCubes(key, cubes.words, cubes.count, sx, sy, sz)
    else this.documentRenderer.removeCubes(key)

    feedQuadBuffer(legacy, key, quadGeometry(geometry), sx, sy, sz)
    feedQuadBuffer(blend, key, quadGeometry(geometry.blend), sx, sy, sz)

    const onScreen = this.hasSectionOnScreen(key)
    const fromBlockChange = this.blockChangedSections.delete(key)
    if (!onScreen) fade.sectionForgotten(key)
    // the stone behind a block that was just broken must not fade in over the sky
    else if (!wasOnScreen && fromBlockChange) fade.sectionShownWithoutFade(key)
    else if (!wasOnScreen) fade.sectionShown(key)
    if (this.worldRendererConfig.showChunkBorders) this.sectionBorders.set(key, onScreen)
    this.farLand.realSectionMeshed(key)
  }

  removeColumn(x: number, z: number, opts?: { preserveClientLight?: boolean }): void {
    super.removeColumn(x, z, opts)
    this.documentRenderer.occlusion.removeColumn(Math.floor(x / 16), Math.floor(z / 16))
    const sectionHeight = this.getSectionHeight()
    for (let y = this.worldMinYRender; y < this.worldMaxYRender; y += sectionHeight) {
      this.documentRenderer.removeSection(`${x},${y},${z}`)
      this.documentRenderer.fade.sectionForgotten(`${x},${y},${z}`)
      this.sectionBorders.set(`${x},${y},${z}`, false)
    }
    this.documentRenderer.fade.columnForgotten(x, z)
    this.farLand.realChunkRemoved(x, z)
    for (const key of [...this.pendingSectionUpdates.keys()]) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) this.dropPendingSection(key)
    }
  }

  resetWorld(): void {
    super.resetWorld()
    this.clearPendingSectionUpdates()
    this.sectionBorders?.clear()
    this.farLand?.realChunksCleared()
    this.documentRenderer?.clearWorld()
  }

  /** First-person camera: the player's feet position plus the eye height (sneaking lowers it). */
  setFirstPersonCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void {
    this.updateCamera(pos?.offset(0, this.playerStateReactive.eyeHeight, 0) ?? null, yaw, pitch, options)
  }

  /**
   * Moves the camera to `pos` (eye position). Like the WebGL renderer, the position eases from where
   * it is to each new target over a short time (physics ticks are coarser than frames); the easing
   * runs in `render()`.
   */
  updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void {
    if (pos) {
      const movementMode: CameraMovementMode = this.playerStateUtils.isSpectatingEntity() ? 'spectating' : (options?.movementMode ?? 'local-player')
      const instant = options?.instant === true || this.displayOptions.inWorldRenderingConfig.instantCameraUpdate === true
      const target = { x: pos.x, y: pos.y, z: pos.z }
      if (
        shouldRestartCameraPositionTween({ target, currentTarget: this.cameraTarget, movementMode, previousMovementMode: this.cameraMovementMode, instant })
      ) {
        this.cameraTarget = target
        this.cameraMovementMode = movementMode
        this.cameraFrom = { x: this.cameraWorldPos.x, y: this.cameraWorldPos.y, z: this.cameraWorldPos.z }
        this.cameraTweenStart = performance.now()
        this.cameraTweenMs = this.hasCameraPosition ? getCameraMovementTweenDurationMs(movementMode, instant) : 0
        this.hasCameraPosition = true
        if (this.cameraTweenMs === 0) this.placeCamera(target.x, target.y, target.z)
      }
    }
    // yaw / pitch (+ damage roll, bobbing) go through CameraShake onto the camera container
    this.cameraShake.setBaseRotation(pitch, yaw)
    const { perspective } = this.playerStateReactive
    if (this.playerStateUtils.isThirdPerson()) {
      const distance = thirdPersonDistance(this.cameraWorldPos, perspective, yaw, pitch, (x, y, z) => this.cameraCollisionBlockCache.isSolidBlock(x, y, z))
      placeThirdPersonCamera(this.camera, perspective, distance)
    } else {
      resetThirdPersonCamera(this.camera)
    }
  }

  private cameraTarget: { x: number; y: number; z: number } | null = null
  private cameraFrom = { x: 0, y: 0, z: 0 }
  private cameraMovementMode: CameraMovementMode | null = null
  private cameraTweenStart = 0
  private cameraTweenMs = 0
  private hasCameraPosition = false

  private advanceCamera(now: number): void {
    const target = this.cameraTarget
    if (!target || this.cameraTweenMs === 0) return
    const t = Math.min(1, (now - this.cameraTweenStart) / this.cameraTweenMs)
    const from = this.cameraFrom
    this.placeCamera(from.x + (target.x - from.x) * t, from.y + (target.y - from.y) * t, from.z + (target.z - from.z) * t)
    if (t >= 1) this.cameraTweenMs = 0
  }

  private placeCamera(x: number, y: number, z: number): void {
    this.cameraWorldPos.set(x, y, z)
    // integer section origin + fractional remainder: float32 in the shaders never holds a raw world coordinate
    const sxi = Math.floor(x / 16)
    const syi = Math.floor(y / 16)
    const szi = Math.floor(z / 16)
    this._sectionOriginRel.set(sxi, syi, szi)
    this._originDelta.set(0, 0, 0)
    this._cameraOriginFrac.set(x - sxi * 16, y - syi * 16, z - szi * 16)
    this.documentRenderer.setCameraOrigin(this._sectionOriginRel, this._originDelta, this._cameraOriginFrac)
    // entities, sounds: scene coordinates are relative to the camera, same as the world passes
    this.sceneOrigin.update(x, y, z)
    this.cameraContainer.position.set(0, 0, 0)
  }

  timeUpdated(newTime: number): void {
    this.modules.updateTimeOfDay(newTime)
    this.skyboxRenderer.updateTime(newTime)
    this.documentRenderer.sunShadows.updateTime(newTime)
    this.syncSkyLevelFromTime(newTime)
  }

  private syncSkyLevelFromTime(timeOfDay: number): void {
    const skyLevel = calculateSkyLightSimple(timeOfDay) / 15
    this.skyLevel = skyLevel
    this.documentRenderer.setSkyLevel(skyLevel)
  }

  /** Called by the backend once per animation frame, before the GPU frame is submitted. `draw`: to the screen, or in VR to the eyes. */
  render(draw: () => void = this.drawToScreen): void {
    this.currentRenderedFrames++
    const start = performance.now()
    const deltaTime = this.lastRenderTime > 0 ? Math.min(Math.max((start - this.lastRenderTime) / 1000, 0), 0.1) : 1 / 60
    this.lastRenderTime = start
    this.advanceCamera(start)
    this.entities.render()
    for (const onRender of this.onRender) onRender(deltaTime)
    this.cursorBlock.render()

    const config = this.displayOptions.inWorldRenderingConfig
    const camera = this.documentRenderer.camera
    const fov = this.smoothFov.update(config.fov, this.playerStateReactive.fovMultiplier, start)
    if (camera.fov !== fov) {
      camera.fov = fov
      camera.updateProjectionMatrix()
    }

    this.farLand.update(start, deltaTime)
    this.skyboxRenderer.update(this.getCameraPosition(), this.viewDistance, deltaTime)
    const fog = this.scene.fog as THREE.Fog | null
    if (fog) this.scene.fogNode ??= createSceneFogNode(fog)
    this.documentRenderer.setFog(fog?.color ?? null, fog?.near, fog?.far)

    this.applyPendingSectionUpdates()
    const from = this.getCameraPosition()
    // from where the third-person camera is, not the player: it can see sections around a corner that the player cannot
    if (this.playerStateUtils.isThirdPerson()) from.add(camera.getWorldPosition(this._cameraOffset))
    this.documentRenderer.updateOcclusion(this.isSmartCullEnabled(), Math.floor(from.x / 16), Math.floor(from.y / 16), Math.floor(from.z / 16))
    // it would need a depth pyramid per eye
    this.documentRenderer.depthCulling = this.cameraGroupVr ? 'off' : this.worldRendererConfig.depthCulling
    this.blockAnimations?.update(this.atlasFrames, start, this.worldRendererConfig.animatedTextures)
    this.syncEffects(start)
    draw()
    this.fireworks.update()
    this.documentRenderer.endFrame()

    const totalTime = performance.now() - start
    this.renderTimeAvgCount++
    this.renderTimeAvg = (this.renderTimeAvg * (this.renderTimeAvgCount - 1) + totalTime) / this.renderTimeAvgCount
    this.renderTimeMax = Math.max(this.renderTimeMax, totalTime)
  }

  private readonly drawToScreen = (): void => {
    const { documentRenderer, postProcessing } = this
    const post = postProcessing.begin(this.postEffects)
    documentRenderer.renderFrame(() => {
      documentRenderer.sunShadows.update(this.worldRendererConfig, this.lastRenderTime, this.cameraWorldPos, this._sectionOriginRel, this._cameraOriginFrac)
    })
    if (post) postProcessing.afterWorld(updatePostFrameInfo(this.postFrameInfo, this, documentRenderer.camera))
    this.renderHands()
    this.waypoints.render()
    if (post) postProcessing.end()
  }

  /** Effect settings of this frame, for the block shaders and the post effects. */
  private syncEffects(now: number): void {
    const config = this.worldRendererConfig
    const { effects, sunShadows } = this.documentRenderer
    // like on WebGL no shadow map in VR, the frame is drawn twice already
    sunShadows.setEnabled(config.sunShadows !== 'off' && !this.cameraGroupVr)
    effects.sync(config, now, this._sectionOriginRel)
    this.documentRenderer.updateFade(config, this.worldSizeParams.minY, now)
    const post = this.postEffects
    post.antialiasing = config.antialiasing
    post.bloom = config.bloom
    post.godRays = config.godRays
    post.vignette = config.vignette
    post.motionBlur = config.motionBlur
  }

  changeBackgroundColor(color: [number, number, number]): void {
    this.scene.background = new THREE.Color(color[0], color[1], color[2])
  }

  changeCardinalLight(cardinalLight: string): void {
    this.worldRendererConfig.cardinalLight = cardinalLight
    this.applyShading()
  }

  private applyShading(): void {
    this.documentRenderer.setShading(this.worldRendererConfig.shadingTheme, this.worldRendererConfig.cardinalLight)
  }

  updateShowChunksBorder(value: boolean): void {
    this.sectionBorders.clear()
    if (!value) return
    for (const key of Object.keys(this.finishedSections)) this.sectionBorders.set(key, this.hasSectionOnScreen(key))
  }

  worldStop(): void {
    this.media.onWorldStop()
    this.entities.clear()
    this.sectionBorders.clear()
    this.waypoints.clear()
    this.fireworks.clear()
    this.clearPendingSectionUpdates()
    this.farLand.realChunksCleared()
    this.documentRenderer.clearWorld()
  }

  destroy(): void {
    this.entities.clear()
    this.media.onWorldGone()
    this.modules.dispose()
    this.skyboxRenderer.dispose()
    this.cursorBlock.dispose()
    this.waypoints.clear()
    this.fireworks.dispose()
    this.sectionBorders.clear()
    this.clearPendingSectionUpdates()
    this.holdingBlock.dispose()
    this.holdingBlockLeft.dispose()
    this.blockAnimations?.dispose()
    this.postProcessing.dispose()
    this.farLand.dispose()
    super.destroy()
    this.documentRenderer.clearWorld()
  }

  get frameStats(): FrameStats {
    return this.documentRenderer.stats
  }
}
