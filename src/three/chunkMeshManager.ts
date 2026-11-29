import * as THREE from 'three'
import * as nbt from 'prismarine-nbt'
import { Vec3 } from 'vec3'
import { MesherGeometryOutput } from '../mesher-shared/shared'
import { getShaderCubeResources } from '../wasm-mesher/bridge/shaderCubeBridge'
import {
  createCubeBlockMaterial,
  computeSectionOriginRel,
  setCubeSkyLevel,
  setCubeShadingTheme,
  setCubeLightmapParams,
  type BlockLightmapParams
} from './shaders/cubeBlockShader'
import {
  computeCameraRelativeUniforms,
  createGlobalLegacyBlendMaterial,
  createGlobalLegacyBlockMaterial,
  createLegacyBlockMaterial,
  setLegacyCameraOrigin,
  setLegacySkyLevel,
  setLegacyLightmapParams,
  type RenderOrigin
} from './shaders/legacyBlockShader'
import { sectionBoxInFrustum, setupLegacySectionMatrix, updateLegacySectionCullState } from './legacySectionCull'
import { GlobalBlockBuffer } from './globalBlockBuffer'
import { buildVisibleCubeSpans } from './cubeDrawSpans'
import { GlobalLegacyBuffer, type LegacySectionGeometry, type VisibleSectionSpan } from './globalLegacyBuffer'
import { computeShaderSectionRaycastAabb, type ShaderSectionRaycastEntry } from './sectionRaycastAabb'
import { getMesh } from './entity/EntityMesh'
import type { WorldRendererThree } from './worldRendererThree'
import { armorModel } from './entity/armorModels'
import { disposeObject } from './threeJsUtils'
import { getBannerTexture, createBannerMesh, releaseBannerTexture } from './bannerRenderer'
import { getSignTexture, releaseSignTexture, disposeAllSignTextures } from './signTextureCache'
import { BlockEntityLightRegistry } from '../lib/blockEntityLightRegistry'
import { isClientLightTraceEnabled, recordClientLightTraceGpuSample } from '../lighting/debug/clientLightTrace'
import { SectionOcclusionCull, hsvToRgb } from './occlusion/sectionOcclusionCull'
import { SectionFadePass } from './sectionFadePass'
import { VISIBILITY_SET_ALL_TRUE } from '../mesher-shared/visibilitySet'

export interface ChunkMeshPool {
  mesh: THREE.Mesh
  inUse: boolean
  lastUsedTime: number
  sectionKey?: string
}

export interface SectionObject extends THREE.Group {
  mesh?: THREE.Mesh<THREE.BufferGeometry, THREE.Material>
  /** Section draws its blend geometry from a pooled mesh (the global blend buffer was full). */
  hasBlendMesh?: boolean
  tilesCount?: number
  blocksCount?: number

  signsContainer?: THREE.Group
  headsContainer?: THREE.Group
  bannersContainer?: THREE.Group
  boxHelper?: THREE.BoxHelper
  /**
   * World-space coordinates of the section origin. Cached so that
   * {@link ChunkMeshManager.updateBoxHelper} can position lazily-created
   * border helpers correctly under camera-relative rendering, where
   * `mesh.position` is proxied to (world - sceneOrigin) and cannot be
   * reused directly for objects that are tracked separately.
   */
  worldX?: number
  worldY?: number
  worldZ?: number
  /** Packed VisibilitySet from mesher (section occlusion graph). */
  visibilitySet?: number
  foutain?: boolean
  /**
   * True while the section is held invisible by the "Batch Chunks Display"
   * (`_renderByChunks`) feature, waiting for the parent chunk to finish meshing
   * before being shown together with the rest of the chunk.
   */
  _waitingForChunkDisplay?: boolean
}

/** Live vs allocated stats for one global GPU buffer (faces or legacy quads). */
export type GlobalBufferSlotStats = {
  used: number
  capacity: number
  sections: number
  usedBytes: number
  capacityBytes: number
}

export type GlobalBufferStats = {
  shaderFaces: GlobalBufferSlotStats | null
  legacyOpaque: GlobalBufferSlotStats | null
  legacyBlend: GlobalBufferSlotStats | null
}

/** How a sign, head or banner object can be reused by a re-mesh of its section (see ChunkMeshManager.reusableBlockEntities). */
interface BlockEntityReuse {
  kind: 'sign' | 'head' | 'banner'
  posKey: string
  signature: string
  entity: unknown
}

export class ChunkMeshManager {
  private static readonly REBASE_THRESHOLD = 65536

  /** Float64 render origin snapped to section granularity; GPU buffers store origins relative to this. */
  private renderOrigin: RenderOrigin = { x: 0, y: 0, z: 0 }

  private readonly meshPool: ChunkMeshPool[] = []
  private readonly activeSections = new Map<string, ChunkMeshPool>()
  readonly sectionObjects: Record<string, SectionObject> = {}
  /**
   * Sections kept invisible because the "Batch Chunks Display" option is on
   * and their parent chunk hasn't finished meshing yet. Keyed by chunk key
   * (`x,z`); flushed by `WorldRendererThree.finishChunk(chunkKey)`.
   */
  readonly waitingChunksToDisplay: Record<string, string[]> = {}
  /**
   * Near-first reveal gate (WASM path): chunks whose meshes are all ready but kept invisible because a nearer column the renderer has
   * is not finished yet, so the world never appears far-first (mesh workers finish columns out of order). Columns the renderer does not
   * have yet do not block: `WorldView` gives columns out nearest first and has already waited for missing ones. No timeout, like vanilla
   * (which has no gate and shows what is compiled): a nearer column that never finishes is a bug to fix, not to hide. Value = when parked.
   */
  readonly pendingNearReveal = new Map<string, number>()
  private poolSize!: number
  private maxPoolSize!: number
  private minPoolSize!: number
  private readonly signHeadsRenderer: SignHeadsRenderer
  private readonly blockEntityLightRegistry = new BlockEntityLightRegistry()
  /**
   * Shared transparent material used as the basis for the wireframe chunk
   * border `BoxHelper` created lazily in {@link updateBoxHelper}. Kept on the
   * manager so the BoxHelper machinery doesn't allocate a new material per
   * section.
   */
  private readonly chunkBoxMaterial = new THREE.MeshBasicMaterial({ color: 0x00_00_00, transparent: true, opacity: 0 })
  /** Shared across all sections — atlas/tint uniforms updated via {@link syncCubeShaderUniforms}. */
  private cubeShaderMaterial: THREE.ShaderMaterial | null = null
  /** Per-section blend meshes — atlas + camera origin updated each frame. */
  private legacyShaderMaterial: THREE.ShaderMaterial | null = null
  private globalLegacyShaderMaterial: THREE.ShaderMaterial | null = null
  private globalLegacyBlendShaderMaterial: THREE.ShaderMaterial | null = null
  private readonly _legacyCullFrustum = new THREE.Frustum()
  private readonly _legacyCullProjScreen = new THREE.Matrix4()
  private readonly _legacyCullBox = new THREE.Box3()
  private readonly _legacyCullBoxMin = new THREE.Vector3()
  private readonly _legacyCullBoxMax = new THREE.Vector3()
  private readonly _visibleSectionSpans: Array<{ key: string; distSq: number }> = []
  /** Sections with geometry in global legacy opaque and/or blend buffers — cull/raycast scan only these. */
  private readonly legacyCullSections = new Map<string, { worldX: number; worldY: number; worldZ: number }>()
  /** numbers the visible draw spans depend on (see updateSectionCullAndSort); unchanged = nothing to rebuild */
  private _lastCullFingerprintNumbers: number[] = []
  private readonly _cullFingerprint: number[] = []
  private lastBufferStateKey = ''
  /** Drives per-frame cull + span rebuild; cleared after updateSectionCullAndSort. */
  cullDirty = true
  private readonly _lastCullCamPos = new THREE.Vector3()
  private readonly _lastCullCamQuat = new THREE.Quaternion()
  private readonly _cullViewQuat = new THREE.Quaternion()
  private _cullCamInitialized = false
  /** Visible blend section keys from last cull pass — used by per-quad blend sort. */
  private _visibleBlendKeys: string[] = []
  /** Opaque geometry of the sections still fading in, drawn blended after the terrain (created on first use). */
  private sectionFadePass: SectionFadePass | null = null
  /** performance.now() when the first of the fading sections finishes: the cull runs again then to hand it back to the terrain pass */
  private _fadeRecheckAtMs = Infinity
  private readonly _lastBlendSortPos = new THREE.Vector3()
  private _lastBlendSortLayoutVersion = -1
  private _blendSortPosInitialized = false
  /** One instanced mesh for all shader-cube faces (single draw call). */
  globalBlockBuffer: GlobalBlockBuffer | null = null
  globalLegacyBuffer: GlobalLegacyBuffer | null = null
  globalLegacyBlendBuffer: GlobalLegacyBuffer | null = null
  /** Tight world AABBs for shader-cube frustum culling (section centers). */
  private readonly shaderSectionRaycastBoxes = new Map<string, ShaderSectionRaycastEntry>()
  private readonly sectionOcclusionCull = new SectionOcclusionCull(() => this.markCullDirty())
  private _lastSmartCullEnabled: boolean | undefined

  // Performance tracking
  private hits = 0
  private misses = 0

  // Debug flag to bypass pooling
  public bypassPooling = false

  // Performance monitoring
  private readonly renderTimes: number[] = []
  private readonly maxRenderTimeSamples = 30
  private _performanceOverrideDistance?: number
  private lastPerformanceCheck = 0
  private readonly performanceCheckInterval = 2000 // Check every 2 seconds

  get performanceOverrideDistance() {
    return this._performanceOverrideDistance ?? 0
  }
  set performanceOverrideDistance(value: number | undefined) {
    this._performanceOverrideDistance = value
    this.updateSectionsVisibility()
  }

  constructor(
    public worldRenderer: WorldRendererThree,
    public scene: THREE.Object3D,
    public material: THREE.Material,
    public worldHeight: number,
    viewDistance = 3
  ) {
    this.updateViewDistance(viewDistance)
    this.signHeadsRenderer = new SignHeadsRenderer(worldRenderer)

    this.initializePool()
  }

  private initializePool() {
    // Create initial pool
    for (let i = 0; i < this.poolSize; i++) {
      const geometry = new THREE.BufferGeometry()
      const mesh = new THREE.Mesh(geometry, this.getLegacyShaderMaterial())
      mesh.visible = false
      mesh.matrixAutoUpdate = false
      mesh.name = 'pooled-section-mesh'

      const poolEntry: ChunkMeshPool = {
        mesh,
        inUse: false,
        lastUsedTime: 0
      }

      this.meshPool.push(poolEntry)
      // Don't add to scene here - meshes will be added to containers
    }
  }

  /** True when section has legacy vertices and/or GPU shader cube instances. */
  sectionHasRenderableContent(geometryData: MesherGeometryOutput): boolean {
    if (geometryData.positions.length > 0) return true
    if ((geometryData.blend?.positions.length ?? 0) > 0) return true
    if (!this.isShaderCubesGpuEnabled()) return false
    return (geometryData.shaderCubes?.count ?? 0) > 0
  }

  isShaderCubesGpuEnabled(): boolean {
    return this.worldRenderer.shaderCubeBlocksEnabled()
  }

  syncCubeShaderUniforms(): void {
    if (!this.isShaderCubesGpuEnabled()) return
    const mat = this.cubeShaderMaterial ?? this.getCubeShaderMaterial()
    if (!mat) return
    const atlas = (this.material as THREE.MeshBasicMaterial).map ?? null
    mat.uniforms.u_atlas.value = atlas
    const resources = getShaderCubeResources()
    if (!resources) return
    const { tintPalette } = resources
    if (!tintPalette.isReady()) {
      tintPalette.createTexture()
    }
    mat.uniforms.u_tintPalette.value = tintPalette.getTexture()
    mat.uniforms.u_debugMode.value = this.worldRenderer.worldRendererConfig.shaderCubeDebugMode ?? 0
    mat.needsUpdate = true
  }

  syncLegacyShaderUniforms(): void {
    const atlas = (this.material as THREE.MeshBasicMaterial).map ?? null
    if (this.legacyShaderMaterial) {
      this.legacyShaderMaterial.uniforms.u_atlas.value = atlas
      this.legacyShaderMaterial.needsUpdate = true
    }
    if (this.globalLegacyShaderMaterial) {
      this.globalLegacyShaderMaterial.uniforms.u_atlas.value = atlas
      this.globalLegacyShaderMaterial.needsUpdate = true
    }
    if (this.globalLegacyBlendShaderMaterial) {
      this.globalLegacyBlendShaderMaterial.uniforms.u_atlas.value = atlas
      this.globalLegacyBlendShaderMaterial.needsUpdate = true
    }
  }

  /** Render-time sky light cap (0–1, from time-of-day / 15). */
  setSkyLevel(value: number): void {
    const cube = this.cubeShaderMaterial ?? (this.isShaderCubesGpuEnabled() ? this.getCubeShaderMaterial() : null)
    if (cube) setCubeSkyLevel(cube, value)
    if (this.legacyShaderMaterial) setLegacySkyLevel(this.legacyShaderMaterial, value)
    if (this.globalLegacyShaderMaterial) setLegacySkyLevel(this.globalLegacyShaderMaterial, value)
    if (this.globalLegacyBlendShaderMaterial) setLegacySkyLevel(this.globalLegacyBlendShaderMaterial, value)
    this.blockEntityLightRegistry.setSkyLevel(value)
    this.worldRenderer.entityLightController?.setSkyLevel(value)
  }

  getSkyLevel(): number {
    return this.blockEntityLightRegistry.getSkyLevel()
  }

  getLightmapParams(): BlockLightmapParams {
    return this.blockEntityLightRegistry.getLightmapParams()
  }

  setShadingTheme(theme: 'vanilla' | 'high-contrast', cardinalLight: string): void {
    const cube = this.cubeShaderMaterial ?? (this.isShaderCubesGpuEnabled() ? this.getCubeShaderMaterial() : null)
    if (cube) setCubeShadingTheme(cube, theme, cardinalLight)
  }

  /** Vanilla-like lightmap curve params (live tuning via window.setBlockLightmap). */
  setBlockLightmapParams(params: BlockLightmapParams): void {
    const cube = this.cubeShaderMaterial ?? (this.isShaderCubesGpuEnabled() ? this.getCubeShaderMaterial() : null)
    if (cube) setCubeLightmapParams(cube, params)
    if (this.legacyShaderMaterial) setLegacyLightmapParams(this.legacyShaderMaterial, params)
    if (this.globalLegacyShaderMaterial) setLegacyLightmapParams(this.globalLegacyShaderMaterial, params)
    if (this.globalLegacyBlendShaderMaterial) setLegacyLightmapParams(this.globalLegacyBlendShaderMaterial, params)
    this.blockEntityLightRegistry.setLightmapParams(params)
    this.worldRenderer.entityLightController?.setLightmapParams(params)
  }

  private getLegacyShaderMaterial(): THREE.ShaderMaterial {
    if (!this.legacyShaderMaterial) {
      this.legacyShaderMaterial = createLegacyBlockMaterial()
      this.worldRenderer.blockEffects.register(this.legacyShaderMaterial, 'legacyBlended')
      this.syncLegacyShaderUniforms()
    }
    return this.legacyShaderMaterial
  }

  private getGlobalLegacyShaderMaterial(): THREE.ShaderMaterial {
    if (!this.globalLegacyShaderMaterial) {
      this.globalLegacyShaderMaterial = createGlobalLegacyBlockMaterial()
      this.worldRenderer.blockEffects.register(this.globalLegacyShaderMaterial, 'legacy')
      this.syncLegacyShaderUniforms()
    }
    return this.globalLegacyShaderMaterial
  }

  private getGlobalLegacyBuffer(): GlobalLegacyBuffer {
    if (!this.globalLegacyBuffer) {
      this.globalLegacyBuffer = new GlobalLegacyBuffer(this.getGlobalLegacyShaderMaterial(), this.scene)
      this.globalLegacyBuffer.setRenderOrigin(this.renderOrigin)
    }
    return this.globalLegacyBuffer
  }

  private getGlobalLegacyBlendShaderMaterial(): THREE.ShaderMaterial {
    if (!this.globalLegacyBlendShaderMaterial) {
      this.globalLegacyBlendShaderMaterial = createGlobalLegacyBlendMaterial()
      this.worldRenderer.blockEffects.register(this.globalLegacyBlendShaderMaterial, 'legacyBlended')
      this.syncLegacyShaderUniforms()
    }
    return this.globalLegacyBlendShaderMaterial
  }

  private getGlobalLegacyBlendBuffer(): GlobalLegacyBuffer {
    if (!this.globalLegacyBlendBuffer) {
      this.globalLegacyBlendBuffer = new GlobalLegacyBuffer(this.getGlobalLegacyBlendShaderMaterial(), this.scene, {
        name: 'globalLegacyBlend',
        initialCapacityQuads: 32_000,
        growthIncrementQuads: 32_000,
        sortBlend: true
      })
      this.globalLegacyBlendBuffer.setRenderOrigin(this.renderOrigin)
    }
    return this.globalLegacyBlendBuffer
  }

  getRenderOrigin(): Readonly<RenderOrigin> {
    return this.renderOrigin
  }

  maybeRebase(camera: RenderOrigin): void {
    const R = this.renderOrigin
    if (
      Math.abs(camera.x - R.x) <= ChunkMeshManager.REBASE_THRESHOLD &&
      Math.abs(camera.y - R.y) <= ChunkMeshManager.REBASE_THRESHOLD &&
      Math.abs(camera.z - R.z) <= ChunkMeshManager.REBASE_THRESHOLD
    ) {
      return
    }

    const newOrigin: RenderOrigin = {
      x: Math.round(camera.x / 16) * 16,
      y: Math.round(camera.y / 16) * 16,
      z: Math.round(camera.z / 16) * 16
    }
    const delta: RenderOrigin = {
      x: newOrigin.x - R.x,
      y: newOrigin.y - R.y,
      z: newOrigin.z - R.z
    }

    this.globalLegacyBuffer?.rebase(delta)
    this.globalLegacyBlendBuffer?.rebase(delta)

    for (const poolEntry of this.activeSections.values()) {
      const sectionKey = poolEntry.sectionKey
      if (!sectionKey) continue
      const sectionObject = this.sectionObjects[sectionKey]
      if (!sectionObject) continue
      setupLegacySectionMatrix(poolEntry.mesh, sectionObject.worldX ?? 0, sectionObject.worldY ?? 0, sectionObject.worldZ ?? 0, newOrigin)
    }

    this.renderOrigin = newOrigin
    this.globalLegacyBuffer?.setRenderOrigin(newOrigin)
    this.globalLegacyBlendBuffer?.setRenderOrigin(newOrigin)
  }

  /** Whether a section still holds a pooled legacy mesh (defer / invariant fallback). */
  sectionUsesPooledLegacyMesh(sectionKey: string): boolean {
    return this.activeSections.has(sectionKey)
  }

  private registerLegacyCullSection(sectionKey: string, worldX: number, worldY: number, worldZ: number): void {
    this.legacyCullSections.set(sectionKey, { worldX, worldY, worldZ })
  }

  private maybeUnregisterLegacyCullSection(sectionKey: string): void {
    const inOpaque = this.globalLegacyBuffer?.hasSection(sectionKey) ?? false
    const inBlend = this.globalLegacyBlendBuffer?.hasSection(sectionKey) ?? false
    if (!inOpaque && !inBlend) {
      this.legacyCullSections.delete(sectionKey)
    }
  }

  private updatePooledLegacyCullState(
    cameraWorldX: number,
    cameraWorldY: number,
    cameraWorldZ: number,
    smartCull: boolean,
    occlusionVisible: ReadonlySet<string>
  ): void {
    for (const poolEntry of this.activeSections.values()) {
      const sectionKey = poolEntry.sectionKey
      if (!sectionKey) continue
      const sectionObject = this.sectionObjects[sectionKey]
      if (!sectionObject) continue

      updateLegacySectionCullState(
        poolEntry.mesh,
        sectionObject.worldX ?? 0,
        sectionObject.worldY ?? 0,
        sectionObject.worldZ ?? 0,
        cameraWorldX,
        cameraWorldY,
        cameraWorldZ,
        this._legacyCullFrustum,
        this._legacyCullBox,
        this._legacyCullBoxMin,
        this._legacyCullBoxMax
      )
      if (smartCull && !occlusionVisible.has(sectionKey)) {
        poolEntry.mesh.visible = false
      }
    }
  }

  isSectionOcclusionVisible(sectionKey: string): boolean {
    return this.sectionOcclusionCull.isSectionVisible(sectionKey)
  }

  hasRegisteredOcclusionSection(sectionKey: string): boolean {
    return this.sectionOcclusionCull.hasRegisteredSection(sectionKey)
  }

  /** Register every section of a loaded column in the occlusion graph (vanilla ViewArea model). */
  registerColumnOcclusionGrid(x: number, z: number, minY: number, maxY: number, sectionHeight: number): void {
    for (let y = minY; y < maxY; y += sectionHeight) {
      const key = `${x},${y},${z}`
      if (this.sectionOcclusionCull.hasRegisteredSection(key)) continue
      this.sectionOcclusionCull.registerSection(key, VISIBILITY_SET_ALL_TRUE, sectionHeight)
    }
    this.markCullDirty()
  }

  unregisterColumnOcclusionGrid(x: number, z: number, minY: number, maxY: number, sectionHeight: number): void {
    for (let y = minY; y < maxY; y += sectionHeight) {
      const key = `${x},${y},${z}`
      if (this.sectionObjects[key]) this.releaseSection(key)
      this.sectionOcclusionCull.unregisterSection(key)
    }
    this.markCullDirty()
  }

  /** Occlusion membership is independent of render geometry (vanilla: ViewArea holds every RenderSection). */
  registerSectionOcclusion(sectionKey: string, geometryData: MesherGeometryOutput): void {
    const sectionHeight = this.worldRenderer.getSectionHeight?.() ?? 16
    this.sectionOcclusionCull.registerSection(sectionKey, geometryData.visibilitySet, sectionHeight)
    this.markCullDirty()
  }

  getOcclusionRebuildStats() {
    return this.sectionOcclusionCull.getLastRebuildStats()
  }

  isOcclusionRebuildPending(): boolean {
    return this.sectionOcclusionCull.isRebuildPending()
  }

  /** Invalidate occlusion graph and mark cull dirty when smart-cull enablement changes. */
  notifySmartCullChanged(smartCull: boolean): void {
    if (this._lastSmartCullEnabled === smartCull) return
    this._lastSmartCullEnabled = smartCull
    if (smartCull) {
      this.sectionOcclusionCull.onSmartCullEnabled()
    } else {
      this.sectionOcclusionCull.onSmartCullDisabled()
    }
    this.markCullDirty()
  }

  /**
   * Shared section visibility + span groups for global legacy and cube buffers.
   */
  updateSectionCullAndSort(camera: THREE.Camera, cameraWorldX: number, cameraWorldY: number, cameraWorldZ: number, smartCull: boolean): void {
    this._legacyCullProjScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    this._legacyCullFrustum.setFromProjectionMatrix(this._legacyCullProjScreen)

    const sectionHeight = this.worldRenderer.getSectionHeight?.() ?? 16
    const worldSizeParams = this.worldRenderer.worldSizeParams ?? { minY: 0, worldHeight: 256 }
    const occlusionVisible = this.sectionOcclusionCull.update({
      smartCull,
      cameraWorldX,
      cameraWorldY,
      cameraWorldZ,
      viewDistance: this.worldRenderer.viewDistance,
      sectionHeight,
      worldMinY: worldSizeParams.minY,
      worldMaxY: worldSizeParams.minY + worldSizeParams.worldHeight
    })
    const applyOcclusionFilter = smartCull && !this.sectionOcclusionCull.isRebuildPending()

    const visible = this._visibleSectionSpans
    visible.length = 0

    for (const sectionKey of this.legacyCullSections.keys()) {
      const sectionObject = this.sectionObjects[sectionKey]
      if (!sectionObject?.visible || sectionObject.worldX === undefined) continue
      const dx = sectionObject.worldX - cameraWorldX
      const dy = (sectionObject.worldY ?? 0) - cameraWorldY
      const dz = (sectionObject.worldZ ?? 0) - cameraWorldZ
      if (sectionBoxInFrustum(dx, dy, dz, this._legacyCullFrustum, this._legacyCullBox, this._legacyCullBoxMin, this._legacyCullBoxMax)) {
        visible.push({ key: sectionKey, distSq: dx * dx + dy * dy + dz * dz })
      }
    }

    if (applyOcclusionFilter) {
      for (let i = visible.length - 1; i >= 0; i--) {
        if (!occlusionVisible.has(visible[i]!.key)) {
          visible.splice(i, 1)
        }
      }
    }

    const opaqueBuf = this.globalLegacyBuffer
    const blendBuf = this.globalLegacyBlendBuffer
    const gb = this.globalBlockBuffer

    // sections still fading in (plain chunk fade) leave the opaque terrain pass for the blended fade pass
    const effects = this.worldRenderer.blockEffects
    const fadeNowMs = performance.now()
    let minFadeLeft = Infinity
    const isFading = (key: string): boolean => {
      const left = effects?.sectionFadeRemaining(key, cameraWorldX, cameraWorldZ, fadeNowMs) ?? 0
      if (left <= 0) return false
      if (left < minFadeLeft) minFadeLeft = left
      return true
    }
    const legacyFading: VisibleSectionSpan[] = []
    const cubeFading: VisibleSectionSpan[] = []

    const opaqueKeys: string[] = []
    const opaqueVisible: VisibleSectionSpan[] = []
    for (const entry of visible) {
      if (!opaqueBuf?.hasSection(entry.key)) continue
      if (isFading(entry.key)) {
        legacyFading.push(entry)
      } else {
        opaqueKeys.push(entry.key)
        opaqueVisible.push(entry)
      }
    }

    const blendVisible = visible.filter(v => blendBuf?.hasSection(v.key))
    blendVisible.sort((a, b) => b.distSq - a.distSq)
    const blendKeys = blendVisible.map(v => v.key)
    this._visibleBlendKeys = blendKeys

    const cubeVisibleKeys: string[] = []
    // draw slots are only needed when the spans are rebuilt (below), not on every frame
    const cubeDrawKeys: string[] = []
    if (gb) {
      gb.forEachSectionSlot((key, slot) => {
        const sectionObject = this.sectionObjects[key]
        // Keep in sync with legacy gate (line 440).
        if (!sectionObject?.visible) return
        const entry = this.shaderSectionRaycastBoxes.get(key)
        if (!entry) {
          return
        }
        const dx = entry.sectionCenterX - cameraWorldX
        const dy = entry.sectionCenterY - cameraWorldY
        const dz = entry.sectionCenterZ - cameraWorldZ
        if (!sectionBoxInFrustum(dx, dy, dz, this._legacyCullFrustum, this._legacyCullBox, this._legacyCullBoxMin, this._legacyCullBoxMax)) {
          return
        }
        const distSq = dx * dx + dy * dy + dz * dz
        if (applyOcclusionFilter && !occlusionVisible.has(key)) {
          return
        }
        cubeVisibleKeys.push(key)
        if (isFading(key)) {
          cubeFading.push({ key, distSq })
          return
        }
        cubeDrawKeys.push(key)
      })
    }
    this._fadeRecheckAtMs = minFadeLeft === Infinity ? Infinity : fadeNowMs + minFadeLeft * 1000

    // What the draw spans depend on, as numbers: joining every visible key into one string (and sorting the key lists for it) on every
    // frame was one of the biggest main-thread allocations on a phone. Key sets are hashed order-independently (two independent 32-bit
    // hashes per set), the blend list in its draw order.
    const fp = this._cullFingerprint
    fp.length = 0
    pushKeySetHash(fp, opaqueKeys)
    pushKeyListHash(fp, blendKeys)
    pushKeySetHash(fp, cubeVisibleKeys)
    pushKeySetHash(fp, legacyFading, e => e.key)
    pushKeySetHash(fp, cubeFading, e => e.key)
    fp.push(
      smartCull ? this.sectionOcclusionCull.getVersion() : -1,
      applyOcclusionFilter ? 1 : 0,
      opaqueBuf?.getLayoutVersion() ?? 0,
      blendBuf?.getLayoutVersion() ?? 0,
      gb?.getLayoutVersion() ?? 0,
      opaqueBuf?.getUploadEpoch() ?? 0,
      blendBuf?.getUploadEpoch() ?? 0,
      gb?.getUploadEpoch() ?? 0
    )
    const last = this._lastCullFingerprintNumbers
    let fingerprintSame = last.length === fp.length
    for (let i = 0; fingerprintSame && i < fp.length; i++) fingerprintSame = last[i] === fp[i]

    if (fingerprintSame && !this.hasPendingBufferWork()) {
      this.updatePooledLegacyCullState(cameraWorldX, cameraWorldY, cameraWorldZ, applyOcclusionFilter, occlusionVisible)
      return
    }
    this._lastCullFingerprintNumbers = fp.slice()

    opaqueBuf?.updateDrawSpans(opaqueVisible, 'opaque')
    blendBuf?.updateDrawSpans(visible, 'sortedBlend')

    if (gb) {
      const visibleSlots: Array<{ start: number; count: number }> = []
      for (const key of cubeDrawKeys) {
        const drawStart = gb.getSectionDrawStart(key)
        const drawCount = gb.getSectionDrawCount(key)
        if (drawStart !== undefined && drawCount !== undefined) {
          visibleSlots.push({ start: drawStart, count: drawCount })
        }
      }
      const spans = buildVisibleCubeSpans(
        visibleSlots,
        gb.getHighWatermark(),
        gb.canUseFullDrawShortcut(),
        (start, end) => gb.isRangeFullyUploaded(start, end),
        gb.getPendingDirtyRanges()
      )
      gb.setVisibleSpans(spans)
    }

    if (legacyFading.length > 0 || cubeFading.length > 0) {
      this.sectionFadePass ??= effects ? new SectionFadePass(this.scene, effects) : null
      this.sectionFadePass?.update(gb, cubeFading, opaqueBuf, legacyFading)
    } else {
      this.sectionFadePass?.clear()
    }

    if (isClientLightTraceEnabled()) {
      const cubeFaces = gb?.getVisibleFaceCount() ?? 0
      const legacyQuads = (opaqueBuf?.getVisibleQuadCount() ?? 0) + (blendBuf?.getVisibleQuadCount() ?? 0)
      const drawableFaces = cubeFaces + legacyQuads
      recordClientLightTraceGpuSample('gpuDrawn', drawableFaces, () => ({
        phase: 'gpuDrawn',
        drawableFaces,
        pendingReplace: !!(gb?.hasPendingReplace() || opaqueBuf?.hasPendingReplace() || blendBuf?.hasPendingReplace()),
        pendingMove: !!(gb?.getPendingMove() || opaqueBuf?.getPendingMove() || blendBuf?.getPendingMove()),
        unuploadedRanges:
          (gb?.getPendingDirtyRanges().length ?? 0) + (opaqueBuf?.getPendingDirtyRanges().length ?? 0) + (blendBuf?.getPendingDirtyRanges().length ?? 0),
        cullReason: smartCull ? 'frustum+occlusion' : 'frustum'
      }))
    }

    this.lastBufferStateKey = this.bufferStateKey()
    this.updatePooledLegacyCullState(cameraWorldX, cameraWorldY, cameraWorldZ, applyOcclusionFilter, occlusionVisible)
  }

  private static readonly BLEND_RESORT_DISTANCE = 1.0

  /** Per-quad back-to-front reorder within visible blend sections; throttled by camera translation. */
  sortVisibleBlendSections(camX: number, camY: number, camZ: number): void {
    const blendBuf = this.globalLegacyBlendBuffer
    if (!blendBuf || this._visibleBlendKeys.length === 0) return

    const layoutVersion = blendBuf.getLayoutVersion()
    const layoutChanged = layoutVersion !== this._lastBlendSortLayoutVersion
    if (this._blendSortPosInitialized && !layoutChanged) {
      const dx = camX - this._lastBlendSortPos.x
      const dy = camY - this._lastBlendSortPos.y
      const dz = camZ - this._lastBlendSortPos.z
      if (dx * dx + dy * dy + dz * dz < ChunkMeshManager.BLEND_RESORT_DISTANCE * ChunkMeshManager.BLEND_RESORT_DISTANCE) {
        return
      }
    }

    for (const key of this._visibleBlendKeys) {
      blendBuf.reorderSectionBlendIndices(key, camX, camY, camZ)
    }

    this._lastBlendSortPos.set(camX, camY, camZ)
    this._blendSortPosInitialized = true
    this._lastBlendSortLayoutVersion = layoutVersion
  }

  private bufferStateKey(): string {
    const b = this.globalBlockBuffer
    const o = this.globalLegacyBuffer
    const bl = this.globalLegacyBlendBuffer
    return [
      o?.getLayoutVersion() ?? 0,
      o?.getUploadEpoch() ?? 0,
      bl?.getLayoutVersion() ?? 0,
      bl?.getUploadEpoch() ?? 0,
      b?.getLayoutVersion() ?? 0,
      b?.getUploadEpoch() ?? 0
    ].join('|')
  }

  /** Mark cull dirty when any buffer's layout or upload state changed since the last cull. */
  markCullDirtyIfBufferStateChanged(): void {
    const key = this.bufferStateKey()
    if (key !== this.lastBufferStateKey) {
      this.markCullDirty()
    }
  }

  markCullDirty(): void {
    this.cullDirty = true
  }

  /** Per frame: a section finished fading in, the cull moves it back to the terrain pass. */
  markCullDirtyIfFadeEnded(nowMs = performance.now()): void {
    if (nowMs >= this._fadeRecheckAtMs) this.markCullDirty()
  }

  hasPendingBufferWork(): boolean {
    const buffers = [this.globalLegacyBuffer, this.globalLegacyBlendBuffer, this.globalBlockBuffer]
    return buffers.some(b => b != null && (b.hasPendingUploads() || b.hasPendingReplace() || b.getPendingMove() != null))
  }

  /** Compare camera pose; mark cull dirty when position or rotation changed. */
  updateCullDirtyFromCamera(camera: THREE.Camera, cameraWorldX: number, cameraWorldY: number, cameraWorldZ: number): void {
    camera.getWorldQuaternion(this._cullViewQuat)
    if (!this._cullCamInitialized) {
      this._lastCullCamPos.set(cameraWorldX, cameraWorldY, cameraWorldZ)
      this._lastCullCamQuat.copy(this._cullViewQuat)
      this._cullCamInitialized = true
      this.cullDirty = true
      return
    }
    const posChanged = this._lastCullCamPos.x !== cameraWorldX || this._lastCullCamPos.y !== cameraWorldY || this._lastCullCamPos.z !== cameraWorldZ
    const quatChanged =
      this._lastCullCamQuat.x !== this._cullViewQuat.x ||
      this._lastCullCamQuat.y !== this._cullViewQuat.y ||
      this._lastCullCamQuat.z !== this._cullViewQuat.z ||
      this._lastCullCamQuat.w !== this._cullViewQuat.w
    if (posChanged || quatChanged) {
      this._lastCullCamPos.set(cameraWorldX, cameraWorldY, cameraWorldZ)
      this._lastCullCamQuat.copy(this._cullViewQuat)
      this.markCullDirty()
    }
  }

  clearCullDirty(): void {
    this.cullDirty = false
  }

  setLegacyCameraOrigin(x: number, y: number, z: number): void {
    const R = this.renderOrigin
    this.worldRenderer.blockEffects.setRenderOrigin(R)
    setLegacyCameraOrigin(this.getLegacyShaderMaterial(), R, x, y, z)
    setLegacyCameraOrigin(this.getGlobalLegacyShaderMaterial(), R, x, y, z)
    setLegacyCameraOrigin(this.getGlobalLegacyBlendShaderMaterial(), R, x, y, z)
    this.globalLegacyBuffer?.setCameraOrigin(x, y, z)
    this.globalLegacyBlendBuffer?.setCameraOrigin(x, y, z)

    const cubeMat = this.cubeShaderMaterial
    if (cubeMat) {
      const { originDelta, cameraOriginFrac } = computeCameraRelativeUniforms(R, x, y, z)
      const sectionOriginRel = computeSectionOriginRel(R)
      const u = cubeMat.uniforms.u_originDelta
      if (u?.value?.set) {
        u.value.set(originDelta.x, originDelta.y, originDelta.z)
      }
      const uf = cubeMat.uniforms.u_cameraOriginFrac
      if (uf?.value?.set) {
        uf.value.set(cameraOriginFrac.x, cameraOriginFrac.y, cameraOriginFrac.z)
      }
      const us = cubeMat.uniforms.u_sectionOriginRel
      if (us?.value?.set) {
        us.value.set(sectionOriginRel.x, sectionOriginRel.y, sectionOriginRel.z)
      }
    }
  }

  private getCubeShaderMaterial(): THREE.ShaderMaterial | null {
    if (!this.isShaderCubesGpuEnabled()) return null
    if (!this.cubeShaderMaterial) {
      this.cubeShaderMaterial = createCubeBlockMaterial()
      this.worldRenderer.blockEffects.register(this.cubeShaderMaterial, 'cube')
      this.syncCubeShaderUniforms()
      const cfg = this.worldRenderer.worldRendererConfig
      setCubeShadingTheme(this.cubeShaderMaterial, cfg.shadingTheme, cfg.cardinalLight)
    }
    return this.cubeShaderMaterial
  }

  private getGlobalBlockBuffer(): GlobalBlockBuffer | null {
    const mat = this.getCubeShaderMaterial()
    if (!mat) return null
    if (!this.globalBlockBuffer) {
      this.globalBlockBuffer = new GlobalBlockBuffer(mat, this.scene)
    }
    return this.globalBlockBuffer
  }

  registerShaderSectionRaycastBox(
    sectionKey: string,
    words: Uint32Array,
    faceCount: number,
    sectionCenterX: number,
    sectionCenterY: number,
    sectionCenterZ: number
  ): void {
    const box = computeShaderSectionRaycastAabb(words, faceCount, sectionCenterX, sectionCenterY, sectionCenterZ)
    if (box) {
      this.shaderSectionRaycastBoxes.set(sectionKey, {
        box,
        sectionCenterX,
        sectionCenterY,
        sectionCenterZ
      })
    } else {
      this.shaderSectionRaycastBoxes.delete(sectionKey)
    }
  }

  unregisterShaderSectionRaycastBox(sectionKey: string): void {
    this.shaderSectionRaycastBoxes.delete(sectionKey)
  }

  /**
   * Update or create a section with new geometry data
   */
  private uploadLegacyPooledMesh(
    poolEntry: ChunkMeshPool,
    geometryData: MesherGeometryOutput | MesherGeometryOutput['blend'],
    sx: number,
    sy: number,
    sz: number
  ): THREE.Mesh<THREE.BufferGeometry, THREE.Material> {
    const { mesh } = poolEntry
    const geo = geometryData!
    this.updateGeometryAttribute(mesh.geometry, 'position', geo.positions, 3)
    this.updateGeometryAttribute(mesh.geometry, 'normal', geo.normals, 3)
    this.updateGeometryAttribute(mesh.geometry, 'color', geo.colors, 3)
    this.updateGeometryAttribute(mesh.geometry, 'a_skyLight', geo.skyLights, 1)
    this.updateGeometryAttribute(mesh.geometry, 'a_blockLight', geo.blockLights, 1)
    this.updateGeometryAttribute(mesh.geometry, 'uv', geo.uvs, 2)
    mesh.geometry.index = new THREE.BufferAttribute(geo.indices as Uint32Array | Uint16Array, 1)
    mesh.geometry.boundingBox = new THREE.Box3(new THREE.Vector3(-8, -8, -8), new THREE.Vector3(8, 8, 8))
    mesh.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), Math.sqrt(3 * 8 ** 2))
    setupLegacySectionMatrix(mesh, sx, sy, sz, this.renderOrigin)
    mesh.visible = false
    mesh.name = 'mesh'
    poolEntry.lastUsedTime = performance.now()
    return mesh as THREE.Mesh<THREE.BufferGeometry, THREE.Material>
  }

  private acquirePooledSectionMesh(sectionKey: string): ChunkMeshPool | null {
    let poolEntry = this.activeSections.get(sectionKey)
    if (!poolEntry) {
      poolEntry = this.acquireMesh()
      if (!poolEntry) {
        console.warn(`ChunkMeshManager: No available mesh in pool for section ${sectionKey}`)
        return null
      }
      this.activeSections.set(sectionKey, poolEntry)
      poolEntry.sectionKey = sectionKey
    }
    return poolEntry
  }

  /**
   * Sign and banner textures released by a re-mesh. The re-mesh cleans the old section first and builds the new one after it: releasing
   * right away dropped the shared textures to zero users, so the new section drew the sign text (640x280 canvas) or banner again and
   * uploaded it, for every re-mesh of a section with signs or banners (light updates, neighbouring chunks arriving).
   */
  private deferredTextureReleases: Array<[(texture: THREE.Texture) => void, THREE.Texture]> | undefined

  /**
   * Signs, heads and banners of the section being re-meshed, by `${kind}|${posKey}`. A re-mesh (light update, neighbour chunk) rebuilt
   * all of them: new meshes and new materials, whose program parameters three.js computes again on the first draw. With 100 banners
   * around a spawn that was ~20 new materials per second and most of the remaining program lookups on a Mali-G57 phone. One with the
   * same block entity object (bot.world keeps it until the server changes it), position, rotation and light is moved to the new section.
   */
  private reusableBlockEntities: Map<string, THREE.Object3D> | undefined

  private stashReusableBlockEntities(container: THREE.Object3D | undefined) {
    if (!container || !this.reusableBlockEntities) return
    for (const child of [...container.children]) {
      const reuse = child.userData.blockEntityReuse as BlockEntityReuse | undefined
      if (!reuse) continue
      container.remove(child)
      this.reusableBlockEntities.set(`${reuse.kind}|${reuse.posKey}`, child)
    }
  }

  private takeReusableBlockEntity(kind: BlockEntityReuse['kind'], posKey: string, signature: string, entity: unknown): THREE.Object3D | undefined {
    const key = `${kind}|${posKey}`
    const object = this.reusableBlockEntities?.get(key)
    if (!object) return undefined
    const reuse = object.userData.blockEntityReuse as BlockEntityReuse
    if (reuse.signature !== signature || reuse.entity !== entity) return undefined
    this.reusableBlockEntities!.delete(key)
    return object
  }

  private disposeBlockEntityObject(object: THREE.Object3D) {
    const reuse = object.userData.blockEntityReuse as BlockEntityReuse | undefined
    const withTextures = object as THREE.Object3D & { bannerMaterial?: THREE.MeshBasicMaterial; bannerTexture?: THREE.Texture; signTexture?: THREE.Texture }
    if (withTextures.bannerMaterial) this.blockEntityLightRegistry.unregister(withTextures.bannerMaterial)
    if (withTextures.bannerTexture) this.releaseBlockEntityTexture(releaseBannerTexture, withTextures.bannerTexture)
    if (withTextures.signTexture) this.releaseBlockEntityTexture(releaseSignTexture, withTextures.signTexture)
    this.worldRenderer.sceneOrigin.removeAndUntrackAll(object)
    object.removeFromParent()
    // sign and banner textures are shared (released above), head skins belong to the head
    disposeObject(object, reuse?.kind === 'head')
  }

  private releaseBlockEntityTexture(release: (texture: THREE.Texture) => void, texture: THREE.Texture) {
    if (this.deferredTextureReleases) this.deferredTextureReleases.push([release, texture])
    else release(texture)
  }

  updateSection(sectionKey: string, geometryData: MesherGeometryOutput): SectionObject | null {
    const outer = this.deferredTextureReleases === undefined
    if (outer) {
      this.deferredTextureReleases = []
      this.reusableBlockEntities = new Map()
    }
    try {
      return this.updateSectionInner(sectionKey, geometryData)
    } finally {
      if (outer) {
        const leftovers = this.reusableBlockEntities!
        this.reusableBlockEntities = undefined
        for (const object of leftovers.values()) this.disposeBlockEntityObject(object)
        const releases = this.deferredTextureReleases!
        this.deferredTextureReleases = undefined
        for (const [release, texture] of releases) release(texture)
      }
    }
  }

  private updateSectionInner(sectionKey: string, geometryData: MesherGeometryOutput): SectionObject | null {
    const hasOpaque = geometryData.positions.length > 0
    const hasBlend = (geometryData.blend?.positions.length ?? 0) > 0
    const hasLegacy = hasOpaque || hasBlend
    const shaderData = geometryData.shaderCubes
    const hasShader = this.isShaderCubesGpuEnabled() && (shaderData?.count ?? 0) > 0
    const willAddOpaqueGlobal = hasOpaque
    const willAddBlendGlobal = hasBlend
    const willAddCubeGlobal = hasShader && !!shaderData

    if (!hasLegacy && !hasShader) {
      this.releaseSection(sectionKey)
      return null
    }

    // Remove existing section object from scene if it exists
    let sectionObject = this.sectionObjects[sectionKey]
    const wasRemesh = sectionObject != null
    if (sectionObject) {
      this.cleanupSection(sectionKey, { forRemesh: true })
    }

    if (wasRemesh) {
      if (!willAddCubeGlobal) this.globalBlockBuffer?.removeSection(sectionKey)
      if (!willAddOpaqueGlobal) this.globalLegacyBuffer?.removeSection(sectionKey)
      if (!willAddBlendGlobal) this.globalLegacyBlendBuffer?.removeSection(sectionKey)
      if (!(hasShader && shaderData)) this.unregisterShaderSectionRaycastBox(sectionKey)
      if (!willAddOpaqueGlobal && !willAddBlendGlobal) this.maybeUnregisterLegacyCullSection(sectionKey)
    }

    if (!hasBlend) {
      this.releasePooledMesh(sectionKey)
    }

    let legacyMesh: THREE.Mesh<THREE.BufferGeometry, THREE.Material> | undefined
    let hasBlendMesh = false

    if (hasOpaque) {
      const opaqueGeo: LegacySectionGeometry = {
        positions: geometryData.positions as Float32Array,
        colors: geometryData.colors as Float32Array,
        skyLights: geometryData.skyLights as Float32Array,
        blockLights: geometryData.blockLights as Float32Array,
        uvs: geometryData.uvs as Float32Array,
        indices: geometryData.indices as Uint32Array | Uint16Array
      }
      // the global buffer is full: this section keeps its own pooled mesh
      const added = this.getGlobalLegacyBuffer().addSection(sectionKey, opaqueGeo, geometryData.sx, geometryData.sy, geometryData.sz)
      if (added) {
        this.registerLegacyCullSection(sectionKey, geometryData.sx, geometryData.sy, geometryData.sz)
      } else {
        const poolEntry = this.acquirePooledSectionMesh(sectionKey)
        if (!poolEntry) return null
        legacyMesh = this.uploadLegacyPooledMesh(poolEntry, geometryData, geometryData.sx, geometryData.sy, geometryData.sz)
      }
    }

    if (hasBlend && geometryData.blend) {
      const blendGeo: LegacySectionGeometry = {
        positions: geometryData.blend.positions as Float32Array,
        colors: geometryData.blend.colors as Float32Array,
        skyLights: geometryData.blend.skyLights as Float32Array,
        blockLights: geometryData.blend.blockLights as Float32Array,
        uvs: geometryData.blend.uvs as Float32Array,
        indices: geometryData.blend.indices as Uint32Array | Uint16Array
      }
      const added = this.getGlobalLegacyBlendBuffer().addSection(sectionKey, blendGeo, geometryData.sx, geometryData.sy, geometryData.sz)
      if (added) {
        this.registerLegacyCullSection(sectionKey, geometryData.sx, geometryData.sy, geometryData.sz)
      } else {
        console.warn(`ChunkMeshManager: blend invariant violation for section ${sectionKey}, using pooled mesh fallback`)
        const poolEntry = this.acquirePooledSectionMesh(sectionKey)
        if (!poolEntry) return null
        const blendMesh = this.uploadLegacyPooledMesh(poolEntry, geometryData.blend, geometryData.sx, geometryData.sy, geometryData.sz)
        legacyMesh = legacyMesh ?? blendMesh
        hasBlendMesh = true
      }
    }

    if (hasShader && shaderData) {
      this.getGlobalBlockBuffer()?.addSection(sectionKey, shaderData.words, shaderData.count)
    }

    sectionObject = new THREE.Group() as SectionObject
    if (legacyMesh) {
      sectionObject.add(legacyMesh)
      sectionObject.mesh = legacyMesh
    }
    if (hasShader && shaderData) {
      this.registerShaderSectionRaycastBox(sectionKey, shaderData.words, shaderData.count, geometryData.sx, geometryData.sy, geometryData.sz)
    }

    let tilesCount = 0
    if (hasOpaque) {
      tilesCount += geometryData.positions.length / 3 / 4
    }
    if (hasBlend && geometryData.blend) {
      tilesCount += geometryData.blend.positions.length / 3 / 4
    }
    if (hasShader && shaderData) {
      tilesCount += shaderData.count
    }
    sectionObject.tilesCount = tilesCount
    sectionObject.hasBlendMesh = hasBlendMesh
    sectionObject.blocksCount = geometryData.blocksCount
    sectionObject.worldX = geometryData.sx
    sectionObject.worldY = geometryData.sy
    sectionObject.worldZ = geometryData.sz
    sectionObject.visibilitySet = geometryData.visibilitySet
    this.registerSectionOcclusion(sectionKey, geometryData)
    // Tag the group so `WorldRendererThree.getThirdPersonCamera` raycast can
    // still find chunk meshes — the old `WorldBlockGeometry` set this name
    // unconditionally; the pooling port lost that and only the border-helper
    // path used to restore it.
    sectionObject.name = 'chunk'

    try {
      // Add signs container
      if (Object.keys(geometryData.signs).length > 0) {
        const signsContainer = new THREE.Group()
        signsContainer.name = 'signs'
        signsContainer.matrixAutoUpdate = false
        for (const [posKey, { isWall, isHanging, rotation }] of Object.entries(geometryData.signs)) {
          const signBlockEntity = this.worldRenderer.blockEntities[posKey]
          if (!signBlockEntity) continue
          const signature = `${isWall}|${isHanging}|${rotation}`
          const reused = this.takeReusableBlockEntity('sign', posKey, signature, signBlockEntity)
          if (reused) {
            signsContainer.add(reused)
            continue
          }
          const [x, y, z] = posKey.split(',')
          const sign = this.signHeadsRenderer.renderSign(new Vec3(+x, +y, +z), rotation, isWall, isHanging, nbt.simplify(signBlockEntity))
          if (!sign) continue
          sign.userData.blockEntityReuse = { kind: 'sign', posKey, signature, entity: signBlockEntity } satisfies BlockEntityReuse
          signsContainer.add(sign)
        }
        sectionObject.add(signsContainer)
        sectionObject.signsContainer = signsContainer
      }

      // Add heads container
      if (Object.keys(geometryData.heads).length > 0) {
        const headsContainer = new THREE.Group()
        headsContainer.name = 'heads'
        headsContainer.matrixAutoUpdate = false
        for (const [posKey, { isWall, rotation }] of Object.entries(geometryData.heads)) {
          const headBlockEntity = this.worldRenderer.blockEntities[posKey]
          if (!headBlockEntity) continue
          const signature = `${isWall}|${rotation}`
          const reused = this.takeReusableBlockEntity('head', posKey, signature, headBlockEntity)
          if (reused) {
            headsContainer.add(reused)
            continue
          }
          const [x, y, z] = posKey.split(',')
          const head = this.signHeadsRenderer.renderHead(new Vec3(+x, +y, +z), rotation, isWall, nbt.simplify(headBlockEntity))
          if (!head) continue
          head.userData.blockEntityReuse = { kind: 'head', posKey, signature, entity: headBlockEntity } satisfies BlockEntityReuse
          headsContainer.add(head)
        }
        sectionObject.add(headsContainer)
        sectionObject.headsContainer = headsContainer
      }

      // Add banners container
      if (Object.keys(geometryData.banners).length > 0) {
        const bannersContainer = new THREE.Group()
        bannersContainer.name = 'banners'
        bannersContainer.matrixAutoUpdate = false
        sectionObject.bannersContainer = bannersContainer
        sectionObject.add(bannersContainer)
        for (const [posKey, bannerMeta] of Object.entries(geometryData.banners)) {
          const { isWall, rotation, blockName, blockLightNorm = 0, skyLightNorm = 1 } = bannerMeta
          const bannerBlockEntity = this.worldRenderer.blockEntities[posKey]
          if (!bannerBlockEntity) continue
          const signature = `${isWall}|${rotation}|${blockName}|${blockLightNorm}|${skyLightNorm}`
          const reused = this.takeReusableBlockEntity('banner', posKey, signature, bannerBlockEntity)
          if (reused) {
            bannersContainer.add(reused)
            continue
          }
          const [x, y, z] = posKey.split(',')
          const bannerTexture = getBannerTexture(this.worldRenderer, blockName, nbt.simplify(bannerBlockEntity))
          if (!bannerTexture) continue
          const skyLevel = this.blockEntityLightRegistry.getSkyLevel()
          const banner = createBannerMesh(new Vec3(+x, +y, +z), rotation, isWall, bannerTexture, blockLightNorm, skyLightNorm, skyLevel)
          if (banner.bannerMaterial) {
            this.blockEntityLightRegistry.register({
              material: banner.bannerMaterial,
              blockLightNorm,
              skyLightNorm
            })
          }
          banner.userData.blockEntityReuse = { kind: 'banner', posKey, signature, entity: bannerBlockEntity } satisfies BlockEntityReuse
          const { x: bwx, y: bwy, z: bwz } = banner.position
          // static: matrices computed once (and again when the scene origin moves), not composed every frame
          for (const child of banner.children) {
            child.matrixAutoUpdate = false
            child.updateMatrix()
          }
          banner.matrixAutoUpdate = false
          this.worldRenderer.sceneOrigin.track(banner, { updateMatrix: true })
          banner.position.set(bwx, bwy, bwz)
          bannersContainer.add(banner)
        }
      }
    } catch (err) {
      console.error('ChunkMeshManager: Error adding signs, heads, or banners to section', err)
    }

    // Store and add to scene
    this.sectionObjects[sectionKey] = sectionObject
    this.scene.add(sectionObject)
    sectionObject.matrixAutoUpdate = false

    // Create chunk border helper eagerly when the option is on so freshly
    // streamed sections immediately get the F3+G yellow wireframe instead of
    // appearing only on the next toggle.
    if (this.worldRenderer.displayOptions?.inWorldRenderingConfig?.showChunkBorders) {
      this.updateBoxHelper(sectionKey, true)
    }

    // Honor "Batch Chunks Display" (`_renderByChunks`): keep this section's
    // mesh hidden until the whole chunk has finished meshing, so users see a
    // chunk appear as a single 16xHx16 tile instead of streaming per-section.
    // Updates to chunks that are already finished bypass batching to avoid
    // flickering on block changes / lighting updates.
    // For the WASM column path we force batching ON regardless of the user
    // setting so the near-first reveal gate has sections to hold.
    const chunkCoords = sectionKey.split(',')
    const chunkKey = `${chunkCoords[0]},${chunkCoords[2]}`
    const renderByChunks = !!this.worldRenderer.displayOptions?.inWorldRenderingConfig?._renderByChunks
    const forceBatchForWasm = !!this.worldRenderer.worldRendererConfig?.wasmMesher
    if ((renderByChunks || forceBatchForWasm) && !this.worldRenderer.finishedChunks[chunkKey]) {
      sectionObject.visible = false
      sectionObject._waitingForChunkDisplay = true
      const list = this.waitingChunksToDisplay[chunkKey] ?? (this.waitingChunksToDisplay[chunkKey] = [])
      if (!list.includes(sectionKey)) list.push(sectionKey)
    }
    // visible now: it fades in (once per load, remeshes keep it shown); a held section fades when its chunk is revealed. A first mesh caused
    // by a block change shows at once (the stone behind a broken block must not fade in over the sky).
    const fromBlockChange = this.worldRenderer.blockChangedSections?.delete(sectionKey) ?? false
    if (!sectionObject._waitingForChunkDisplay) {
      if (fromBlockChange) this.worldRenderer.blockEffects?.sectionShownWithoutFade(sectionKey)
      else this.worldRenderer.blockEffects?.sectionShown(sectionKey)
    }

    this.markCullDirty()
    return sectionObject
  }

  /**
   * Reveal all sections of a chunk that were held invisible by the
   * "Batch Chunks Display" option. Called from `WorldRendererThree.finishChunk`.
   *
   * For the WASM path: if a nearer column is not finished yet, the reveal is deferred (parked in `pendingNearReveal`) and re-checked on
   * the next chunkFinished / column removal / player move.
   */
  finishChunkDisplay(chunkKey: string): void {
    const sectionKeys = this.waitingChunksToDisplay[chunkKey]
    if (!sectionKeys) {
      // No held sections (empty column / non-batched path) — but the
      // chunk just transitioned to finished, so re-check pending farther.
      this.tryRevealPending()
      return
    }
    if (this.isWasmGateActive() && this.isBlockedByNearer(chunkKey)) {
      this.pendingNearReveal.set(chunkKey, Date.now())
      this.tryRevealPending()
      return
    }
    this.flushChunkDisplay(chunkKey)
    this.tryRevealPending()
  }

  private flushChunkDisplay(chunkKey: string): void {
    const sectionKeys = this.waitingChunksToDisplay[chunkKey]
    this.pendingNearReveal.delete(chunkKey)
    if (!sectionKeys) return
    for (const sectionKey of sectionKeys) {
      const sectionObject = this.sectionObjects[sectionKey]
      if (!sectionObject) continue
      sectionObject._waitingForChunkDisplay = false
      sectionObject.visible = true
      this.worldRenderer.blockEffects?.sectionShown(sectionKey)
    }
    delete this.waitingChunksToDisplay[chunkKey]
    this.markCullDirty()
  }

  // Re-check every parked entry. One pass is enough: parked chunks are finished, so showing one never unblocks another.
  tryRevealPending(): void {
    if (this.pendingNearReveal.size === 0) return
    for (const chunkKey of [...this.pendingNearReveal.keys()]) {
      if (!this.isBlockedByNearer(chunkKey)) this.flushChunkDisplay(chunkKey)
    }
  }

  // Drop gate state for an unloaded column and re-evaluate any farther
  // chunks that may have been blocked by it.
  onChunkRemovedFromGate(chunkKey: string): void {
    this.pendingNearReveal.delete(chunkKey)
    delete this.waitingChunksToDisplay[chunkKey]
    this.tryRevealPending()
  }

  private isWasmGateActive(): boolean {
    return !!this.worldRenderer.worldRendererConfig?.wasmMesher
  }

  /** True while a column strictly nearer to the viewer than `chunkKey` is loaded but not finished. */
  private isBlockedByNearer(chunkKey: string): boolean {
    const viewer = this.worldRenderer.viewerChunkPosition
    if (!viewer) return false
    const ownParts = chunkKey.split(',')
    if (ownParts.length !== 2) return false
    const playerCx = Math.floor(viewer.x / 16)
    const playerCz = Math.floor(viewer.z / 16)
    const distanceSq = (x: number, z: number) => ((x >> 4) - playerCx) ** 2 + ((z >> 4) - playerCz) ** 2
    const myDist = distanceSq(Number(ownParts[0]), Number(ownParts[1]))
    if (myDist === 0) return false
    const { finishedChunks, loadedChunks } = this.worldRenderer
    for (const otherKey in loadedChunks) {
      if (otherKey === chunkKey || finishedChunks[otherKey]) continue
      const parts = otherKey.split(',')
      if (parts.length !== 2) continue
      if (distanceSq(Number(parts[0]), Number(parts[1])) < myDist) return true
    }
    return false
  }

  cleanupSection(sectionKey: string, opts?: { forRemesh?: boolean }) {
    // unloaded (not a remesh): it fades in again when it comes back
    if (!opts?.forRemesh) this.worldRenderer.blockEffects?.sectionForgotten(sectionKey)
    // Remove section object from scene
    const sectionObject = this.sectionObjects[sectionKey]
    if (sectionObject) {
      // Drop from any pending "batch display" queue so we don't try to flip
      // visibility on a stale (released) object later.
      if (sectionObject._waitingForChunkDisplay) {
        const chunkCoords = sectionKey.split(',')
        const chunkKey = `${chunkCoords[0]},${chunkCoords[2]}`
        const list = this.waitingChunksToDisplay[chunkKey]
        if (list) {
          const idx = list.indexOf(sectionKey)
          if (idx !== -1) list.splice(idx, 1)
          if (list.length === 0) delete this.waitingChunksToDisplay[chunkKey]
        }
      }
      if (opts?.forRemesh) {
        this.stashReusableBlockEntities(sectionObject.signsContainer)
        this.stashReusableBlockEntities(sectionObject.headsContainer)
        this.stashReusableBlockEntities(sectionObject.bannersContainer)
      }
      // Cleanup banner textures before disposing
      if (sectionObject.bannersContainer) {
        for (const child of sectionObject.bannersContainer.children) {
          const banner = child as THREE.Group & { bannerMaterial?: THREE.MeshBasicMaterial; bannerTexture?: THREE.Texture }
          if (banner.bannerMaterial) {
            this.blockEntityLightRegistry.unregister(banner.bannerMaterial)
          }
          if (banner.bannerTexture) {
            this.releaseBlockEntityTexture(releaseBannerTexture, banner.bannerTexture)
          }
        }
        // the banner textures are shared (released above), only the meshes go
        this.disposeContainer(sectionObject.bannersContainer, false)
      }
      if (!opts?.forRemesh) {
        this.globalBlockBuffer?.removeSection(sectionKey)
        this.globalLegacyBuffer?.removeSection(sectionKey)
        this.globalLegacyBlendBuffer?.removeSection(sectionKey)
        this.maybeUnregisterLegacyCullSection(sectionKey)
        this.unregisterShaderSectionRaycastBox(sectionKey)
      }
      this.markCullDirty()
      // Release shared sign textures (refcount) before disposing meshes
      if (sectionObject.signsContainer) {
        for (const child of sectionObject.signsContainer.children) {
          const sign = child as THREE.Group & { signTexture?: THREE.Texture }
          if (sign.signTexture) this.releaseBlockEntityTexture(releaseSignTexture, sign.signTexture)
        }
        this.disposeContainer(sectionObject.signsContainer, false)
      }
      if (sectionObject.headsContainer) {
        this.disposeContainer(sectionObject.headsContainer)
      }
      this.worldRenderer.sceneOrigin.removeAndUntrackAll(sectionObject)
      this.scene.remove(sectionObject)
      // boxHelper lives directly on the scene (so it stays world-anchored
      // under camera-relative rendering), so it must be cleaned up explicitly
      // — `removeAndUntrackAll` above only walks `sectionObject` descendants.
      if (sectionObject.boxHelper) {
        this.worldRenderer.sceneOrigin.removeAndUntrack(sectionObject.boxHelper)
        this.scene.remove(sectionObject.boxHelper)
        sectionObject.boxHelper.geometry.dispose()
        const helperMat = sectionObject.boxHelper.material as THREE.Material | THREE.Material[]
        if (Array.isArray(helperMat)) {
          for (const m of helperMat) m.dispose()
        } else {
          helperMat.dispose()
        }
        sectionObject.boxHelper = undefined
      }
      delete this.sectionObjects[sectionKey]
    }
  }

  /**
   * Release a section and return its mesh to the pool
   */
  private releasePooledMesh(sectionKey: string): void {
    const poolEntry = this.activeSections.get(sectionKey)
    if (!poolEntry) return

    poolEntry.mesh.visible = false
    poolEntry.inUse = false
    poolEntry.sectionKey = undefined
    poolEntry.lastUsedTime = 0
    this.clearGeometry(poolEntry.mesh.geometry)
    this.activeSections.delete(sectionKey)
    this.cleanupExcessMeshes()
  }

  releaseSection(sectionKey: string): boolean {
    this.cleanupSection(sectionKey)

    const poolEntry = this.activeSections.get(sectionKey)
    if (!poolEntry) {
      return false
    }

    // Hide mesh and mark as available
    poolEntry.mesh.visible = false
    poolEntry.inUse = false
    poolEntry.sectionKey = undefined
    poolEntry.lastUsedTime = 0

    // Clear geometry to free memory
    this.clearGeometry(poolEntry.mesh.geometry)

    this.activeSections.delete(sectionKey)

    // Memory cleanup: if pool exceeds max size and we have free meshes, remove one
    this.cleanupExcessMeshes()

    return true
  }

  /**
   * Get section object if it exists
   */
  getSectionObject(sectionKey: string): SectionObject | undefined {
    return this.sectionObjects[sectionKey]
  }

  /**
   * Update box helper for a section
   */
  updateBoxHelper(sectionKey: string, showChunkBorders: boolean, chunkBoxMaterial: THREE.Material = this.chunkBoxMaterial) {
    const sectionObject = this.sectionObjects[sectionKey]
    if (!sectionObject) return

    if (showChunkBorders) {
      if (!sectionObject.boxHelper) {
        // Build a 16x16x16 reference mesh in world coordinates so BoxHelper's
        // `setFromObject` produces the correct geometry. The reference mesh is
        // not added to the scene; only the resulting BoxHelper is.
        const staticChunkMesh = new THREE.Mesh(new THREE.BoxGeometry(16, 16, 16), chunkBoxMaterial)
        const boxHelper = new THREE.BoxHelper(staticChunkMesh, 0xff_ff_00)
        boxHelper.name = 'helper'
        // Add directly to the scene and track it through sceneOrigin so that
        // camera-relative rendering (floating origin) keeps the helper pinned
        // to its world coordinates instead of following the camera.
        const sx = sectionObject.worldX ?? 0
        const sy = sectionObject.worldY ?? 0
        const sz = sectionObject.worldZ ?? 0
        this.worldRenderer.sceneOrigin.track(boxHelper, { updateMatrix: true })
        boxHelper.position.set(sx, sy, sz)
        boxHelper.updateMatrix()
        this.scene.add(boxHelper)
        sectionObject.boxHelper = boxHelper
      }
      sectionObject.boxHelper.visible = true
    } else if (sectionObject.boxHelper) {
      sectionObject.boxHelper.visible = false
    }
  }

  /**
   * Create / toggle chunk border helpers for every active section. Used by
   * `WorldRendererThree.updateShowChunksBorder` so the F3+G hotkey works
   * after the move from `WorldBlockGeometry` (which created the helpers
   * eagerly per section) to the pooled `ChunkMeshManager`.
   */
  updateAllBoxHelpers(showChunkBorders: boolean) {
    for (const sectionKey of Object.keys(this.sectionObjects)) {
      this.updateBoxHelper(sectionKey, showChunkBorders)
    }
  }

  /**
   * Debug overlay: tint section borders by occlusion BFS step (Java ChunkCullingDebugRenderer paths mode).
   */
  updateCaveCullingDebug(enabled: boolean, smartCull: boolean): void {
    if (!enabled) {
      for (const sectionKey of Object.keys(this.sectionObjects)) {
        const sectionObject = this.sectionObjects[sectionKey]
        if (sectionObject?.boxHelper && !this.worldRenderer.displayOptions?.inWorldRenderingConfig?.showChunkBorders) {
          sectionObject.boxHelper.visible = false
        }
      }
      return
    }

    for (const [sectionKey, sectionObject] of Object.entries(this.sectionObjects)) {
      if (!sectionObject) continue
      if (!sectionObject.boxHelper) {
        this.updateBoxHelper(sectionKey, true)
      }
      const helper = sectionObject.boxHelper
      if (!helper) continue
      helper.visible = true
      const color = !smartCull
        ? 0x00_ff_00
        : this.sectionOcclusionCull.isSectionVisible(sectionKey)
          ? hsvToRgb(this.sectionOcclusionCull.getStep(sectionKey) ?? 0)
          : 0xff_00_00
      const mat = helper.material as THREE.LineBasicMaterial
      mat.color.setHex(color)
    }
  }

  /**
   * Get mesh for section if it exists
   */
  getSectionMesh(sectionKey: string): THREE.Mesh | undefined {
    return this.activeSections.get(sectionKey)?.mesh
  }

  /**
   * Check if section is managed by this pool
   */
  hasSection(sectionKey: string): boolean {
    return this.activeSections.has(sectionKey)
  }

  /**
   * Update pool size based on new view distance
   */
  updateViewDistance(maxViewDistance: number) {
    // Calculate dynamic pool size based on view distance
    const chunksInView = (maxViewDistance * 2 + 1) ** 2
    const maxSectionsPerChunk = this.worldHeight / 16
    const avgSectionsPerChunk = 5
    this.minPoolSize = Math.floor(chunksInView * avgSectionsPerChunk)
    this.maxPoolSize = Math.floor(chunksInView * maxSectionsPerChunk) + 1
    this.poolSize ??= this.minPoolSize

    // Expand pool if needed to reach optimal size
    if (this.minPoolSize > this.poolSize) {
      const targetSize = Math.min(this.minPoolSize, this.maxPoolSize)
      this.expandPool(targetSize)
    }

    console.log(`ChunkMeshManager: Updated view max distance to ${maxViewDistance}, pool: ${this.poolSize}/${this.maxPoolSize}, optimal: ${this.minPoolSize}`)
  }

  /**
   * Get pool statistics
   */
  getGlobalBufferStats(): GlobalBufferStats {
    const snapshotLegacy = (buffer: GlobalLegacyBuffer | null): GlobalBufferSlotStats | null => {
      if (!buffer) return null
      return {
        used: buffer.getHighWatermark(),
        capacity: buffer.getCapacityQuads(),
        sections: buffer.getSectionCount(),
        usedBytes: buffer.getUsedMemoryBytes(),
        capacityBytes: buffer.getMemoryBytes()
      }
    }

    const cubes = this.globalBlockBuffer
    return {
      shaderFaces: cubes
        ? {
            used: cubes.getHighWatermark(),
            capacity: cubes.getCapacityFaces(),
            sections: cubes.getSectionCount(),
            usedBytes: cubes.getUsedMemoryBytes(),
            capacityBytes: cubes.getMemoryBytes()
          }
        : null,
      legacyOpaque: snapshotLegacy(this.globalLegacyBuffer),
      legacyBlend: snapshotLegacy(this.globalLegacyBlendBuffer)
    }
  }

  getDrawnStats(): { cubeFaces: number; legacyOpaqueQuads: number; legacyBlendQuads: number } {
    return {
      cubeFaces: this.globalBlockBuffer?.getVisibleFaceCount() ?? 0,
      legacyOpaqueQuads: this.globalLegacyBuffer?.getVisibleQuadCount() ?? 0,
      legacyBlendQuads: this.globalLegacyBlendBuffer?.getVisibleQuadCount() ?? 0
    }
  }

  getStats() {
    const freeCount = this.meshPool.filter(entry => !entry.inUse).length
    const hitRate = this.hits + this.misses > 0 ? ((this.hits / (this.hits + this.misses)) * 100).toFixed(1) : '0'
    const memoryUsage = this.getEstimatedMemoryUsage()

    return {
      poolSize: this.poolSize,
      activeCount: this.activeSections.size,
      freeCount,
      hitRate: `${hitRate}%`,
      hits: this.hits,
      misses: this.misses,
      memoryUsage
    }
  }

  /**
   * Get total tiles rendered
   */
  getTotalTiles(): number {
    return Object.values(this.sectionObjects).reduce((acc, obj) => acc + (obj.tilesCount || 0), 0)
  }

  /**
   * Get total blocks rendered
   */
  getTotalBlocks(): number {
    return Object.values(this.sectionObjects).reduce((acc, obj) => acc + (obj.blocksCount || 0), 0)
  }

  /**
   * Estimate memory usage in MB
   */
  getEstimatedMemoryUsage(): { total: string; breakdown: any } {
    let totalBytes = 0
    let positionBytes = 0
    let normalBytes = 0
    let colorBytes = 0
    let uvBytes = 0
    let indexBytes = 0
    let shaderInstanceBytes = 0

    const globalGeom = this.globalBlockBuffer?.mesh.geometry
    if (globalGeom) {
      for (const name of ['a_w0', 'a_w1', 'a_w2', 'a_w3'] as const) {
        const attr = globalGeom.getAttribute(name)
        if (attr) {
          const bytes = attr.array.byteLength
          shaderInstanceBytes += bytes
          totalBytes += bytes
        }
      }
    }

    const legacyGlobalBytes = this.globalLegacyBuffer?.getMemoryBytes() ?? 0
    const legacyBlendGlobalBytes = this.globalLegacyBlendBuffer?.getMemoryBytes() ?? 0
    totalBytes += legacyGlobalBytes + legacyBlendGlobalBytes
    positionBytes += legacyGlobalBytes + legacyBlendGlobalBytes

    const totalMB = (totalBytes / (1024 * 1024)).toFixed(2)

    return {
      total: `${totalMB} MB`,
      breakdown: {
        position: `${(positionBytes / (1024 * 1024)).toFixed(2)} MB`,
        normal: `${(normalBytes / (1024 * 1024)).toFixed(2)} MB`,
        color: `${(colorBytes / (1024 * 1024)).toFixed(2)} MB`,
        uv: `${(uvBytes / (1024 * 1024)).toFixed(2)} MB`,
        index: `${(indexBytes / (1024 * 1024)).toFixed(2)} MB`,
        shaderInstances: `${(shaderInstanceBytes / (1024 * 1024)).toFixed(2)} MB`
      }
    }
  }

  /**
   * Cleanup and dispose resources
   */
  dispose() {
    // Release all active sections (snapshot keys to avoid mutating map during iteration)
    const activeKeys = [...this.activeSections.keys()]
    for (const sectionKey of activeKeys) {
      this.releaseSection(sectionKey)
    }

    this.signHeadsRenderer.dispose()

    // Dispose all meshes and geometries
    for (const poolEntry of this.meshPool) {
      // Meshes will be removed from scene when their parent containers are removed
      poolEntry.mesh.geometry.dispose()
    }

    this.meshPool.length = 0
    this.activeSections.clear()
    this.chunkBoxMaterial.dispose()
    this.shaderSectionRaycastBoxes.clear()
    this.lastBufferStateKey = ''
    this.sectionFadePass?.dispose()
    this.sectionFadePass = null
    this._fadeRecheckAtMs = Infinity
    this.globalBlockBuffer?.dispose()
    this.globalBlockBuffer = null
    this.globalLegacyBuffer?.dispose()
    this.globalLegacyBuffer = null
    this.globalLegacyBlendBuffer?.dispose()
    this.globalLegacyBlendBuffer = null
    for (const material of [this.cubeShaderMaterial, this.legacyShaderMaterial, this.globalLegacyShaderMaterial, this.globalLegacyBlendShaderMaterial]) {
      if (material) this.worldRenderer.blockEffects.unregister(material)
    }
    this.cubeShaderMaterial?.dispose()
    this.cubeShaderMaterial = null
    this.legacyShaderMaterial?.dispose()
    this.legacyShaderMaterial = null
    this.globalLegacyShaderMaterial?.dispose()
    this.globalLegacyShaderMaterial = null
    this.globalLegacyBlendShaderMaterial?.dispose()
    this.globalLegacyBlendShaderMaterial = null
    this.pendingNearReveal.clear()
    this.sectionOcclusionCull.clear()
  }

  // Private helper methods

  private acquireMesh(): ChunkMeshPool | undefined {
    if (this.bypassPooling) {
      const entry: ChunkMeshPool = {
        mesh: new THREE.Mesh(new THREE.BufferGeometry(), this.getLegacyShaderMaterial()),
        inUse: true,
        lastUsedTime: performance.now()
      }
      this.meshPool.push(entry)
      this.poolSize++
      return entry
    }

    // Find first available mesh
    for (const entry of this.meshPool) {
      if (!entry.inUse) {
        entry.inUse = true
        entry.lastUsedTime = performance.now()
        this.hits++
        return entry
      }
    }

    // No free mesh — expand pool
    this.misses++
    let newPoolSize = Math.min(this.poolSize + 16, this.maxPoolSize)
    if (newPoolSize <= this.meshPool.length) {
      // Already at or above max, do emergency expansion
      newPoolSize = this.meshPool.length + 8
      this.maxPoolSize = newPoolSize
      console.warn(`ChunkMeshManager: Pool exhausted (${this.poolSize}/${this.maxPoolSize}). Emergency expansion to ${newPoolSize}`)
    }
    this.expandPool(newPoolSize)

    // Try again — find the newly added free entry (no recursion)
    for (let i = this.meshPool.length - 1; i >= 0; i--) {
      const entry = this.meshPool[i]
      if (!entry.inUse) {
        entry.inUse = true
        entry.lastUsedTime = performance.now()
        return entry
      }
    }

    // Should never happen — expandPool guarantees new entries
    throw new Error('ChunkMeshManager: Failed to acquire mesh after pool expansion')
  }

  private expandPool(newSize: number) {
    const currentLength = this.meshPool.length
    this.poolSize = newSize

    // Add new meshes to pool
    for (let i = currentLength; i < newSize; i++) {
      const geometry = new THREE.BufferGeometry()
      const mesh = new THREE.Mesh(geometry, this.getLegacyShaderMaterial())
      mesh.visible = false
      mesh.matrixAutoUpdate = false
      mesh.name = 'pooled-section-mesh'

      const poolEntry: ChunkMeshPool = {
        mesh,
        inUse: false,
        lastUsedTime: 0
      }

      this.meshPool.push(poolEntry)
      // Don't add to scene here - meshes will be added to containers
    }
  }

  private updateGeometryAttribute(geometry: THREE.BufferGeometry, name: string, array: Float32Array, itemSize: number) {
    const attribute = geometry.getAttribute(name)

    if (attribute && attribute.count === array.length / itemSize) {
      // Reuse existing attribute
      ;(attribute.array as Float32Array).set(array)
      attribute.needsUpdate = true
    } else {
      // Create new attribute (this will dispose the old one automatically)
      geometry.setAttribute(name, new THREE.BufferAttribute(array, itemSize))
    }
  }

  private clearGeometry(geometry: THREE.BufferGeometry) {
    const attributes = ['position', 'normal', 'color', 'a_skyLight', 'a_blockLight', 'uv']
    for (const name of attributes) {
      if (geometry.hasAttribute(name)) {
        geometry.deleteAttribute(name)
      }
    }
    if (geometry.index) {
      geometry.setIndex(null)
    }
    geometry.boundingBox = null
    geometry.boundingSphere = null
  }

  private cleanupExcessMeshes() {
    // If pool size exceeds max and we have free meshes, remove some
    if (this.poolSize > this.maxPoolSize) {
      const freeCount = this.meshPool.filter(entry => !entry.inUse).length
      if (freeCount > 0) {
        const excessCount = Math.min(this.poolSize - this.maxPoolSize, freeCount)
        for (let i = 0; i < excessCount; i++) {
          const freeIndex = this.meshPool.findIndex(entry => !entry.inUse)
          if (freeIndex !== -1) {
            const poolEntry = this.meshPool[freeIndex]
            poolEntry.mesh.geometry.dispose()
            this.meshPool.splice(freeIndex, 1)
            this.poolSize--
          }
        }
        // console.log(`ChunkMeshManager: Cleaned up ${excessCount} excess meshes. Pool size: ${this.poolSize}/${this.maxPoolSize}`)
      }
    }
  }

  private disposeContainer(container: THREE.Group, cleanTextures = true) {
    disposeObject(container, cleanTextures)
  }

  /**
   * Record render time for performance monitoring
   */
  recordRenderTime(renderTime: number): void {
    this.renderTimes.push(renderTime)
    if (this.renderTimes.length > this.maxRenderTimeSamples) {
      this.renderTimes.shift()
    }

    // Check performance periodically
    const now = performance.now()
    if (now - this.lastPerformanceCheck > this.performanceCheckInterval) {
      this.checkPerformance()
      this.lastPerformanceCheck = now
    }
  }

  /**
   * Get current effective render distance
   */
  getEffectiveRenderDistance(): number {
    return this.performanceOverrideDistance || this.worldRenderer.viewDistance
  }

  /**
   * Force reset performance override
   */
  resetPerformanceOverride(): void {
    this.performanceOverrideDistance = undefined
    this.renderTimes.length = 0
    console.log('ChunkMeshManager: Performance override reset')
  }

  /**
   * Get average render time
   */
  getAverageRenderTime(): number {
    if (this.renderTimes.length === 0) return 0
    return this.renderTimes.reduce((sum, time) => sum + time, 0) / this.renderTimes.length
  }

  /**
   * Check if performance is degraded and adjust render distance
   */
  private checkPerformance(): void {
    if (this.renderTimes.length < this.maxRenderTimeSamples) return

    const avgRenderTime = this.getAverageRenderTime()
    const targetRenderTime = 16.67 // 60 FPS target (16.67ms per frame)
    const performanceThreshold = targetRenderTime * 1.5 // 25ms threshold

    if (avgRenderTime > performanceThreshold) {
      // Performance is bad, reduce render distance
      const currentViewDistance = this.worldRenderer.viewDistance
      const newDistance = Math.max(1, Math.floor(currentViewDistance * 0.8))

      if (!this.performanceOverrideDistance || newDistance < this.performanceOverrideDistance) {
        this.performanceOverrideDistance = newDistance
        console.warn(`ChunkMeshManager: Performance degraded (${avgRenderTime.toFixed(2)}ms avg). Reducing effective render distance to ${newDistance}`)
      }
    } else if (this.performanceOverrideDistance && avgRenderTime < targetRenderTime * 1.1) {
      // Performance is good, gradually restore render distance
      const currentViewDistance = this.worldRenderer.viewDistance
      const newDistance = Math.min(currentViewDistance, this.performanceOverrideDistance + 1)

      if (newDistance !== this.performanceOverrideDistance) {
        this.performanceOverrideDistance = newDistance >= currentViewDistance ? undefined : newDistance
        console.log(`ChunkMeshManager: Performance improved. Restoring render distance to ${newDistance}`)
      }
    }
  }

  /**
   * Hide sections beyond performance override distance
   */
  updateSectionsVisibility(): void {
    const cameraPos = this.worldRenderer.cameraSectionPos
    const objects = this.sectionObjects
    // every frame: for..in instead of Object.entries (an array per section per frame was a top main-thread allocation)
    for (const sectionKey in objects) {
      const sectionObject = objects[sectionKey]!
      // Don't override "Batch Chunks Display" hiding — those sections must
      // stay invisible until their chunk finishes meshing.
      if (sectionObject._waitingForChunkDisplay) {
        sectionObject.visible = false
        continue
      }
      if (!this.performanceOverrideDistance) {
        sectionObject.visible = true
        continue
      }

      const [x, y, z] = sectionKey.split(',').map(Number)
      const sectionPos = { x: x / 16, y: y / 16, z: z / 16 }

      // Calculate distance using hypot (same as render distance calculation)
      const dx = sectionPos.x - cameraPos.x
      const dz = sectionPos.z - cameraPos.z
      const distance = Math.floor(Math.hypot(dx, dz))

      sectionObject.visible = distance <= this.performanceOverrideDistance
    }
  }
}

/**
 * How far (blocks) the sign text plane floats in front of the board's face. It has to be clear of the depth noise between the text
 * mesh and the block shaders (both write the logarithmic depth, and the values differ by a position dependent amount): with 0.0001
 * the text was hidden by its own board at about a third of the player positions (measured over 60 random positions near a sign: 19
 * with hidden text, up to all 6 signs at once; 0 with 0.0011). 0.004 is about 1/16 of a texel: not visible, even at grazing angles.
 */
const SIGN_TEXT_DEPTH_GAP = 0.004

class SignHeadsRenderer {
  constructor(public worldRendererThree: WorldRendererThree) {}

  dispose() {
    disposeAllSignTextures()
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
      const { skinTexturesProxy } = this.worldRendererThree.worldRendererConfig
      if (skinTexturesProxy) {
        skinUrl = skinUrl?.replace('http://textures.minecraft.net/', skinTexturesProxy).replace('https://textures.minecraft.net/', skinTexturesProxy)
      }

      const mesh = getMesh(this.worldRendererThree, skinUrl, armorModel.head as any)
      const group = new THREE.Group()
      if (isWall) {
        mesh.position.set(0, 0.3125, 0.3125)
      }
      // move head model down as armor have a different offset than blocks
      mesh.position.y -= 23 / 16
      group.add(mesh)
      this.worldRendererThree.sceneOrigin.track(group)
      group.position.set(position.x + 0.5, position.y + 0.045, position.z + 0.5)
      group.rotation.set(0, -THREE.MathUtils.degToRad(rotation * (isWall ? 90 : 45 / 2)), 0)
      group.scale.set(0.8, 0.8, 0.8)
      return group
    } catch (err) {
      console.error('Error decoding player texture:', err)
    }
  }

  renderSign(position: Vec3, rotation: number, isWall: boolean, isHanging: boolean, blockEntity) {
    const tex = getSignTexture(this.worldRendererThree, blockEntity, isHanging)

    if (!tex) return

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, transparent: true }))
    mesh.renderOrder = 999

    const lineHeight = 7 / 16
    const scaleFactor = isHanging ? 1.3 : 1
    mesh.scale.set(1 * scaleFactor, lineHeight * scaleFactor, 1 * scaleFactor)

    const thickness = (isHanging ? 2 : 1.5) / 16
    const wallSpacing = 0.25 / 16
    if (isWall && !isHanging) {
      mesh.position.set(0, 0, -0.5 + thickness + wallSpacing + SIGN_TEXT_DEPTH_GAP)
    } else {
      mesh.position.set(0, 0, thickness / 2 + SIGN_TEXT_DEPTH_GAP)
    }

    const group = new THREE.Group() as THREE.Group & { signTexture?: THREE.Texture }
    group.rotation.set(0, -THREE.MathUtils.degToRad(rotation * (isWall ? 90 : 45 / 2)), 0)
    group.add(mesh)
    group.signTexture = tex
    const height = (isHanging ? 10 : 8) / 16
    const heightOffset = (isHanging ? 0 : isWall ? 4.333 : 9.333) / 16
    const textPosition = height / 2 + heightOffset
    // static: matrices computed once (and again when the scene origin moves), not composed every frame
    mesh.matrixAutoUpdate = false
    mesh.updateMatrix()
    group.matrixAutoUpdate = false
    this.worldRendererThree.sceneOrigin.track(group, { updateMatrix: true })
    group.position.set(position.x + 0.5, position.y + textPosition, position.z + 0.5)
    return group
  }
}

/** FNV-1a and a second multiplicative hash of a string, without allocating. */
function hashKey(key: string, seed: number, mul: number): number {
  let h = seed
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, mul)
  }
  return h >>> 0
}

/** Order-independent hash of a set of keys: count, and sums of two independent per-key hashes (32 bits each). */
function pushKeySetHash<T>(out: number[], items: readonly T[], keyOf?: (item: T) => string) {
  let a = 0
  let b = 0
  for (const item of items) {
    const key = keyOf ? keyOf(item) : (item as unknown as string)
    a = (a + hashKey(key, 2_166_136_261, 16_777_619)) >>> 0
    b = (b + hashKey(key, 0x9e_37_79_b9, 0x85_eb_ca_6b)) >>> 0
  }
  out.push(items.length, a, b)
}

/** Order-dependent hash of a key list (two independent 32-bit hashes). */
function pushKeyListHash(out: number[], keys: readonly string[]) {
  let a = 2_166_136_261
  let b = 0x9e_37_79_b9
  for (const key of keys) {
    a = Math.imul(a ^ hashKey(key, 2_166_136_261, 16_777_619), 16_777_619) >>> 0
    b = Math.imul(b ^ hashKey(key, 0x9e_37_79_b9, 0x85_eb_ca_6b), 0x85_eb_ca_6b) >>> 0
  }
  out.push(keys.length, a, b)
}
