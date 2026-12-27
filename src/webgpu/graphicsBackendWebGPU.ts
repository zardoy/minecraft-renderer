/**
 * WebGPU graphics backend.
 *
 * Registers through the same `GraphicsBackendLoader` seam as the three.js backends, so the app can
 * select it at runtime. Renders the world geometry (full blocks, other block shapes, water and
 * glass) with GPU culling and indirect draws (see `documentRendererGPU.ts`), plus entities, the hand,
 * the block outline, positional sound and the menu background through the three.js modules.
 */

import { Vec3 } from 'vec3'
import * as THREE from 'three/webgpu'
import * as tween from '@tweenjs/tween.js'

import type { GraphicsBackend, GraphicsBackendLoader, GraphicsInitOptions, DisplayWorldOptions } from '../graphicsBackend'
import type { UpdateCameraOptions } from '../graphicsBackend/types'
import type { FeedChunkPacketPayload } from '../worldView/types'
import { setSectionTraceEnabled } from '../lib/sectionTrace'
import { getEffectMethods } from '../three/effectMethods'
import { FrameTuning, startWorldTuning } from '../three/frameTuning'
import { detectGpuRenderer, detectGpuRendererInWorker, isWeakMobileGpu } from '../graphicsBackend/gpuTier'
import { resolveMenuBackgroundMode, type MenuBackgroundOptions } from '../three/menuBackground/types'
import { createWebGPURenderer, DocumentRendererGPU } from './documentRendererGPU'
import { MenuBackgroundGPU } from './menuBackgroundGPU'
import type { TunnelBackground } from './tunnelBackground'
import { detectWebGpuSupport } from './capabilities'
import { cutoutTilesOfAtlas } from './cutoutTiles'
import { WorldRendererWebGPU } from './worldRendererWebGPU'
import { createPageHost, type FrameStatsPanel, type WebGPUBackendHost } from './backendHost'
import { getShaderCubeResources } from '../wasm-mesher/bridge/shaderCubeBridge'
import { WebGpuVr } from './xr/webGpuVr'

/** Nearest-filtered, non-flipped atlas texture, like the WebGL path's. */
function textureFromBitmap(bitmap: ImageBitmap): THREE.Texture {
  const texture = new THREE.Texture(bitmap as unknown as HTMLImageElement)
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

/** Fallback palette (index 0 = white) for worlds whose resources carry no tint data. */
function whiteTintPalette(): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint8Array(256 * 4).fill(255), 256, 1)
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.needsUpdate = true
  return texture
}

/** Faces to reserve up front: about 6000 per loaded column, so a normal world rarely grows the buffer. */
function estimateFaces(viewDistance: number): number {
  const side = viewDistance * 2 + 1
  return Math.max(512_000, side * side * 6000)
}

/** World methods the client calls through `backend.backendMethods`; the rest are no-ops for now. */
function createBackendMethods(world: WorldRendererWebGPU) {
  const methods: Record<string, (...args: any[]) => any> = {
    feedChunkPacket(payload: FeedChunkPacketPayload) {
      world.feedChunkPacket(payload)
    },
    getHighestBlocks: world.getHighestBlocks.bind(world),
    getBlockInfo: world.getBlockInfo.bind(world),
    updateCustomBlock: world.updateCustomBlock.bind(world),
    downloadMesherLog: world.downloadMesherLog.bind(world),
    // entities are the three.js Entities module running in the WebGPU scene
    updateMap: world.entities.updateMap.bind(world.entities),
    playEntityAnimation: world.entities.playAnimation.bind(world.entities),
    damageEntity: world.entities.handleDamageEvent.bind(world.entities),
    updatePlayerSkin: world.entities.updatePlayerSkin.bind(world.entities),
    setPlayerVoiceState: world.entities.setPlayerVoiceState.bind(world.entities),
    applyTemporaryPlayerSkinOverride: world.entities.applyTemporaryPlayerSkinOverride.bind(world.entities),
    updateEntityModel: world.entities.updateEntityModel.bind(world.entities),
    playEntityModelAnimation: world.entities.playEntityModelAnimation.bind(world.entities),
    shakeFromDamage: world.cameraShake.shakeFromDamage.bind(world.cameraShake),
    changeHandSwingingState: world.changeHandSwingingState.bind(world),
    setSkyboxImage: world.skyboxRenderer.setSkyboxImage.bind(world.skyboxRenderer),
    launchFirework: world.fireworks.launchFirework.bind(world.fireworks),
    addWaypoint: world.waypoints.addWaypoint.bind(world.waypoints),
    removeWaypoint: world.waypoints.removeWaypoint.bind(world.waypoints),
    addMedia: world.media.addMedia.bind(world.media),
    destroyMedia: world.media.destroyMedia.bind(world.media),
    setControlMode: world.media.setControlMode.bind(world.media),
    setVideoPlaying: world.media.setVideoPlaying.bind(world.media),
    setVideoSeeking: world.media.setVideoSeeking.bind(world.media),
    setVideoVolume: world.media.setVideoVolume.bind(world.media),
    setVideoSpeed: world.media.setVideoSpeed.bind(world.media),
    handleUserClick: world.media.handleUserClick.bind(world.media),
    onPageInteraction: world.media.onPageInteraction.bind(world.media),
    ...getEffectMethods(world),
    reloadWorld() {},
    setSectionTrace(enabled: boolean) {
      setSectionTraceEnabled(enabled)
    },
    remeshAllSectionsForDebug() {
      const keys = Object.keys(world.finishedSections)
      for (const key of keys) world.requestFullGeometry(key)
      return keys.length
    },
    getChunksDebugState() {
      return {
        loadedSectionsChunks: { ...world.finishedChunks },
        loadedChunks: { ...world.loadedChunks },
        finishedChunks: { ...world.finishedChunks }
      }
    }
  }
  const warned = new Set<string>()
  return new Proxy(methods, {
    get(target, name) {
      if (typeof name !== 'string' || name === 'then') return undefined
      if (name in target) return target[name]
      return (..._args: any[]) => {
        if (!warned.has(name)) {
          warned.add(name)
          console.debug(`[webgpu] backend method ${name} is not supported yet`)
        }
      }
    }
  })
}

class WebGPUBackend implements GraphicsBackend {
  id = 'webgpu'
  displayName = 'WebGPU Blocking'

  private documentRenderer: DocumentRendererGPU | undefined
  private worldRenderer: WorldRendererWebGPU | undefined
  private menu: MenuBackgroundGPU | TunnelBackground | undefined
  /** Settles once the last `startMenuBackground` is done with the canvas, whether it was still wanted or not. */
  private menuStart: Promise<void> = Promise.resolve()
  /** Counts `disconnect` calls: a menu start that finds another number is no longer wanted. */
  private session = 0
  private methods: ReturnType<typeof createBackendMethods> | undefined
  private stats: FrameStatsPanel | undefined
  private sizeChanged = false
  /** Frame limit, Auto resolution, Auto smoothness: the same as on WebGL. */
  private readonly tuning = new FrameTuning(() => this.initOptions.config)
  private stopTuning: (() => void) | undefined
  /** The screen's, as of the last `applySize`. */
  private devicePixelRatio = 1
  /** What the canvas has now. */
  private pixelRatio = 0
  private rendering = true
  private frameRequest: number | undefined
  /** Only on the page: a worker has no headset. */
  private vr: WebGpuVr | undefined

  constructor(
    private readonly initOptions: GraphicsInitOptions,
    private readonly host: WebGPUBackendHost = createPageHost()
  ) {}

  private wantedPixelRatio(): number {
    return this.tuning.pixelRatio(this.tuning.basePixelRatio(this.devicePixelRatio))
  }

  private applySize(): void {
    const { width, height, pixelRatio } = this.host.getSize()
    this.sizeChanged = false
    this.devicePixelRatio = pixelRatio || 1
    this.pixelRatio = this.wantedPixelRatio()
    this.documentRenderer?.setSize(width, height, this.pixelRatio)
    this.menu?.setSize(width, height, this.pixelRatio)
  }

  private readonly tick = (now: number): void => {
    this.frameRequest = requestAnimationFrame(this.tick)
    const { statsVisible } = this.initOptions.config
    if (statsVisible !== undefined) this.stats?.setVisibility(statsVisible)
    const { menu } = this
    if (!this.rendering || !(menu || this.worldRenderer?.active)) {
      this.tuning.skipFrame()
      return
    }
    if (!this.tuning.shouldRender(now)) return
    this.tuning.beginFrame(performance.now())
    this.stats?.markStart()
    // a new size clears the canvas: right before the draw, so that the empty canvas is never shown
    if (this.sizeChanged || this.wantedPixelRatio() !== this.pixelRatio) this.applySize()
    // entity movement and damage tints run on the global tween group (the WebGL backend updates it the same way)
    tween.update()
    if (menu) menu.render(now)
    else this.worldRenderer!.render()
    this.stats?.markEnd()
    // a changed pixel ratio is picked up by the next frame
    this.tuning.endFrame(performance.now(), this.tuning.basePixelRatio(this.devicePixelRatio))
  }

  /** What the automatic settings do now, for the debug screen. */
  private readonly tuningStatus = (): string => this.tuning.statusText(this.pixelRatio)

  get backendMethods() {
    return this.methods
  }

  /** Positional world sounds (the client plays every block / entity sound through this). */
  get soundSystem() {
    return this.worldRenderer?.soundSystem
  }

  async startMenuBackground(options?: MenuBackgroundOptions): Promise<void> {
    this.disconnect()
    this.menuStart = this.openMenu({ ...this.initOptions.config.menuBackground, ...options }, this.session, this.menuStart)
    await this.menuStart
  }

  /** Never rejects: the menu works without its background, and `startWorld` waits for this. */
  private async openMenu(options: MenuBackgroundOptions, session: number, previous: Promise<void>): Promise<void> {
    await previous
    if (session !== this.session) return
    try {
      const support = await detectWebGpuSupport()
      if (!support.supported) throw new Error(support.reason)
      if (session !== this.session) return
      const canvas = this.host.openCanvas()
      const menu = (await this.openTunnel(canvas, options)) ?? new MenuBackgroundGPU(await createWebGPURenderer(canvas, support), options)
      if (session !== this.session) {
        menu.dispose()
        return
      }
      this.menu = menu
      this.stats = this.host.createStats(this.initOptions.config.statsVisible)
      this.applySize()
      this.host.onResize = () => {
        this.sizeChanged = true
      }
      this.startLoop()
      if (menu instanceof MenuBackgroundGPU) await menu.start()
    } catch (err) {
      console.error('[webgpu] no menu background', err)
      if (session === this.session) this.disconnect()
    }
  }

  /** The tunnel has a small WebGPU device of its own, without three. Undefined for the other styles, or if it can't start. */
  private async openTunnel(canvas: HTMLCanvasElement | OffscreenCanvas, options: MenuBackgroundOptions): Promise<TunnelBackground | undefined> {
    const mode = resolveMenuBackgroundMode(options)
    if (mode !== 'tunnel' && mode !== 'tunnelCalm') return undefined
    try {
      // about 30 KB nobody else has to load
      const { createTunnelBackground } = await import('./tunnelBackground')
      return await createTunnelBackground(canvas, { calm: mode === 'tunnelCalm', reducedMotion: options.reducedMotion })
    } catch (err) {
      console.warn('[webgpu] the menu tunnel did not start, showing V2', err)
      return undefined
    }
  }

  getMenuBackground(): MenuBackgroundGPU | undefined {
    return this.menu instanceof MenuBackgroundGPU ? this.menu : undefined
  }

  /** Builds the renderer from the world's resources (the atlas exists only once they loaded). */
  async startWorld(options: DisplayWorldOptions): Promise<void> {
    this.disconnect()
    // a menu that is still starting has the same canvas in the render worker
    await this.menuStart
    const resources = options.resourcesManager.currentResources
    if (!resources?.blocksAtlasImage) throw new Error('WebGPU backend: resourcesManager has no blocksAtlasImage')

    const atlas = textureFromBitmap(resources.blocksAtlasImage)
    // the tint palette is built by the shader-cube bridge, like on the WebGL path
    const palette = getShaderCubeResources()?.tintPalette
    if (palette && !palette.isReady()) palette.createTexture()
    const tintPalette = (palette?.getTexture() as unknown as THREE.Texture | null) ?? whiteTintPalette()

    const canvas = this.host.openCanvas()
    this.stats = this.host.createStats(this.initOptions.config.statsVisible)

    const viewDistance = Number((options.worldView as any)?.viewDistance) || 8
    this.documentRenderer = await DocumentRendererGPU.create({
      canvas,
      atlas,
      atlasJson: resources.blocksAtlasJson,
      tintPalette,
      cutoutTiles: cutoutTilesOfAtlas(resources.blocksAtlasImage),
      initialCapacityFaces: estimateFaces(viewDistance)
    })
    if (isWeakMobileGpu(typeof document === 'undefined' ? detectGpuRendererInWorker() : detectGpuRenderer())) this.tuning.startBelowFullResolution()
    const { gpuTimer } = this.documentRenderer
    this.tuning.gpuMs = () => gpuTimer.frameMs()
    this.applySize()
    this.host.onResize = () => {
      this.sizeChanged = true
    }

    // WorldRendererCommon connects itself to the world view and owns the mesher workers
    this.worldRenderer = new WorldRendererWebGPU(this.documentRenderer, this.initOptions, options)
    this.methods = createBackendMethods(this.worldRenderer)
    this.stopTuning = startWorldTuning(this.tuning, this.worldRenderer, options, this.tuningStatus, () => (this.initOptions.config.statsVisible ?? 0) > 1)
    ;(globalThis as any).world = this.worldRenderer
    await this.worldRenderer.worldReadyPromise

    this.startLoop()
    if (typeof document !== 'undefined') {
      this.vr = new WebGpuVr(this.worldRenderer, { pause: () => this.stopLoop(), resume: () => this.startLoop(), isRendering: () => this.rendering })
    }
  }

  private startLoop(): void {
    this.stopLoop()
    // after a VR session: the time in it is not one long frame
    this.tuning.skipFrame()
    this.frameRequest = requestAnimationFrame(this.tick)
  }

  private stopLoop(): void {
    if (this.frameRequest !== undefined) cancelAnimationFrame(this.frameRequest)
    this.frameRequest = undefined
  }

  updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void {
    this.worldRenderer?.setFirstPersonCamera(pos, yaw, pitch, options)
  }

  setRendering(rendering: boolean): void {
    this.rendering = rendering
    if (this.worldRenderer) this.worldRenderer.renderingActive = rendering
  }

  getDebugOverlay(): { left?: Record<string, string>; right?: Record<string, string> } {
    const dr = this.documentRenderer
    if (!dr) return {}
    const s = dr.stats
    // the overlay polls this while it is open: the queries stop on their own once it closes
    const gpu = dr.gpuTimer.request()
    const gpuTime = dr.gpuTimer.supported
      ? gpu
        ? `${(gpu.cullMs + gpu.worldMs + gpu.overlayMs).toFixed(2)} ms (cull ${gpu.cullMs.toFixed(2)}, world ${gpu.worldMs.toFixed(2)}, hand and effects ${gpu.overlayMs.toFixed(2)})`
        : 'measuring...'
      : 'n/a (no timestamp-query)'
    return {
      left: {
        Renderer: `WebGPU ${dr.support.adapterInfo.vendor} ${dr.support.adapterInfo.architecture}`,
        'GPU faces': `${(s.visibleFaces / 1e6).toFixed(2)}M visible / ${(s.usedFaces / 1e6).toFixed(2)}M (cap ${(s.capacityFaces / 1e6).toFixed(1)}M)`,
        'GPU quads': `${(s.visibleQuads / 1e3).toFixed(0)}k / ${(s.usedQuads / 1e3).toFixed(0)}k, blend ${(s.visibleBlendQuads / 1e3).toFixed(0)}k / ${(s.usedBlendQuads / 1e3).toFixed(0)}k`,
        'GPU frame CPU': `${s.cpuFrameMs.toFixed(2)} ms`,
        'GPU time': gpuTime,
        Auto: this.tuningStatus(),
        'Smart Cull': this.worldRenderer?.isSmartCullEnabled()
          ? `${dr.occlusion.visitedSections} sections in sight, rebuild ${dr.occlusion.lastRebuildMs.toFixed(2)} ms`
          : 'off',
        'Behind blocks': dr.depthCullGate.isActive(dr.depthCulling)
          ? `${(dr.depthCullGate.hidden / 1000).toFixed(0)}k faces left out`
          : `off (${dr.depthCulling})`,
        'Geo Memory': `${(dr.gpuBytes / 1024 / 1024).toFixed(0)} MB`
      }
    }
  }

  disconnect(): void {
    this.session++
    this.menu?.dispose()
    this.menu = undefined
    this.vr?.dispose()
    this.vr = undefined
    this.stopLoop()
    this.stopTuning?.()
    this.stopTuning = undefined
    this.worldRenderer?.destroy()
    this.worldRenderer = undefined
    this.methods = undefined
    this.documentRenderer?.dispose()
    this.documentRenderer = undefined
    this.stats?.dispose()
    this.stats = undefined
    this.host.closeCanvas()
    if ((globalThis as any).world instanceof WorldRendererWebGPU) (globalThis as any).world = undefined
  }
}

const createGraphicsBackendWebGPU: GraphicsBackendLoader = async (initOptions: GraphicsInitOptions): Promise<GraphicsBackend> => {
  const support = await detectWebGpuSupport()
  if (!support.supported) {
    const error = new Error(`WebGPU backend unavailable: ${support.reason}`)
    initOptions.callbacks.displayCriticalError(error)
    throw error
  }
  return new WebGPUBackend(initOptions)
}

createGraphicsBackendWebGPU.id = 'webgpu'
createGraphicsBackendWebGPU.displayName = 'WebGPU Blocking'
createGraphicsBackendWebGPU.description =
  'WebGPU, rendering on the main thread (Blocking): the world is culled on the GPU and drawn with a few indirect draws, so far less CPU per frame. Requires WebGPU (Chrome / Edge 113+, Safari 26).'

export default createGraphicsBackendWebGPU
export { createGraphicsBackendWebGPU, WebGPUBackend }
