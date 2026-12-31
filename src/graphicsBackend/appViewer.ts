/**
 * AppViewer - Base application viewer for Minecraft renderer.
 *
 * This is the main entry point for integrating the renderer into an application.
 * It manages:
 * - Graphics backend loading and lifecycle
 * - World view management
 * - Player state
 * - Renderer state
 */

import { Vec3 } from 'vec3'
import { proxy, ref } from 'valtio'
import { subscribeKey } from 'valtio/utils'
import type {
  GraphicsBackend,
  GraphicsBackendConfig,
  GraphicsBackendLoader,
  GraphicsInitOptions,
  DisplayWorldOptions,
  RendererReactiveState,
  NonReactiveState,
  UpdateCameraOptions
} from './types'
import { WorldView, WorldProvider, WorldViewWorker } from '../worldView'
import { getInitialPlayerState } from './playerState'
import { defaultWorldRendererConfig, defaultGraphicsBackendConfig, getDefaultRendererState, WorldRendererConfig } from './config'
import { clientLightUrlOverride } from './rendererOptionsSync'
import { isMobile } from '../lib/simpleUtils'
import { PlayerStateReactive } from '../playerState/playerState'
import { ResourcesManager, ResourcesManagerTransferred } from '../resourcesManager'
import { MESH_WORKER_SCRIPT, WORLD_WORKER_SCRIPT } from '../world-mesher/messages'
import { preloadMesherWorkerScript } from './preloadWorkers'
import type { MenuBackgroundOptions } from '../three/menuBackground/types'
import type { RendererStorageOptions } from './rendererDefaultOptions'

export interface AppViewerOptions {
  config?: Partial<GraphicsBackendConfig>
  rendererConfig?: Partial<WorldRendererConfig>
  menuBackground?: MenuBackgroundOptions
}

/**
 * AppViewer - Main application viewer class.
 *
 * This is designed to be extended for specific use cases (game client, playground, etc.)
 */
export class AppViewer {
  waitBackendLoadPromises: Promise<void>[] = []

  onWorldStart?: () => void
  onBeforeWorldStart?: () => void

  // World view
  worldView?: WorldView

  // Configuration
  readonly config: GraphicsBackendConfig
  readonly menuBackgroundOptions: MenuBackgroundOptions
  readonly inWorldRenderingConfig: WorldRendererConfig

  // Backend
  backend?: GraphicsBackend
  backendLoader?: GraphicsBackendLoader
  /** Changes with every load and disconnect: a load that is no longer the current one must not set `backend`. */
  private backendLoadId = 0
  private currentState?: {
    method: string
    args: any[]
  }

  // Display state
  currentDisplay: 'menu' | 'world' | null = null

  // Player state
  playerState = {
    reactive: getInitialPlayerState()
  }

  // Renderer state
  rendererState: RendererReactiveState
  private unsubscribeViewDistanceLimit: (() => void) | undefined
  private unsubscribeGraphicsLost: (() => void) | undefined
  /** The renderer of the running world cannot draw any more, the app has to start one again. WebGL gets its context back by itself. */
  onGraphicsLost?: (reason: string) => void
  nonReactiveState: NonReactiveState

  // World ready promise
  worldReady!: Promise<void>
  private resolveWorldReady!: () => void

  // Timing
  lastCamUpdate = 0

  /** Bound by `subscribeRendererOptions` / `bindRendererOptions` — source of truth for renderer-owned settings. */
  private getRendererOptions?: () => RendererStorageOptions

  constructor(
    options: AppViewerOptions = {},
    public resourcesManager: ResourcesManager = new ResourcesManager()
  ) {
    const { menuBackground } = options.config ?? {}
    // reactive: this is how later changes (frame limit, resolution, ...) reach a renderer in a worker
    this.config = proxy({
      ...defaultGraphicsBackendConfig,
      ...options.config,
      // may hold a resources manager
      menuBackground: menuBackground && ref(menuBackground)
    })
    this.menuBackgroundOptions = {
      ...options.config?.menuBackground,
      ...options.menuBackground
    }
    this.inWorldRenderingConfig = proxy({
      ...defaultWorldRendererConfig,
      ...(typeof window !== 'undefined' && isMobile() && { depthCulling: 'off' as const, farLandCellPixels: 8 }),
      ...options.rendererConfig
    })
    // `?clientLight=0|1` forces client light off / on (live testing). An explicit code override wins; without a browser
    // location this is a no-op (unit tests keep testing the default). Spawn still requires session version 1.17 or newer
    // (`shouldSpawnClientLightOwner`); other versions keep server light.
    if (options.rendererConfig?.enableClientLight === undefined && typeof location !== 'undefined') {
      try {
        const forced = clientLightUrlOverride()
        if (forced !== undefined) this.inWorldRenderingConfig.enableClientLight = forced
      } catch {
        // ignore malformed URL in non-browser runtimes
      }
    }

    const defaultState = getDefaultRendererState()
    this.rendererState = defaultState.reactive
    this.nonReactiveState = defaultState.nonReactive

    this.initWorldReadyPromise()
  }

  private initWorldReadyPromise(): void {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.worldReady = promise
    this.resolveWorldReady = resolve
  }

  /** Preload the scripts of the world and mesh workers (HTTP validate + ephemeral Worker + `mc-web-ping` / `mc-web-pong`). */
  async preloadWorkers(): Promise<void> {
    await Promise.all([WORLD_WORKER_SCRIPT, MESH_WORKER_SCRIPT].map(async script => preloadMesherWorkerScript({ script })))
  }

  /** Wire app options storage (valtio proxy) for backend init (WebGL gpuPreference, etc.). */
  bindRendererOptions(getOptions: () => RendererStorageOptions): void {
    this.getRendererOptions = getOptions
  }

  /**
   * Load a graphics backend. Loaders can take a while (one that starts a worker does): if another load or a disconnect comes in the
   * meantime, this one is dropped and what it created is disconnected.
   */
  async loadBackend(loader: GraphicsBackendLoader): Promise<void> {
    if (this.backend) {
      this.disconnectBackend()
    }

    const loadId = ++this.backendLoadId
    this.backendLoader = loader
    await Promise.all(this.waitBackendLoadPromises)
    if (loadId !== this.backendLoadId) return
    this.waitBackendLoadPromises = []

    const loaderOptions: GraphicsInitOptions = {
      config: this.config,
      getRendererOptions: this.getRendererOptions,
      callbacks: {
        displayCriticalError: error => {
          console.error('[AppViewer] Critical error:', error)
        },
        setRendererSpecificSettings: (key, value) => {
          // Override in implementation
        },
        fireCustomEvent: (eventName, ...args) => {
          // Override in implementation
        }
      },
      rendererSpecificSettings: {}
    }

    const backend = await loader(loaderOptions)
    if (loadId !== this.backendLoadId) {
      backend.disconnect()
      return
    }
    this.backend = backend

    // Execute queued action if exists
    if (this.currentState) {
      if (this.currentState.method === 'startMenuBackground') {
        this.startMenuBackground(...this.currentState.args)
      } else {
        const { method, args } = this.currentState
        ;(this.backend as any)[method](...args)
      }
    }
  }

  /**
   * Start the world with a given world provider and render distance.
   */
  async startWorld(
    world: WorldProvider,
    renderDistance: number,
    playerStateReactive: PlayerStateReactive = this.playerState.reactive,
    startPosition?: Vec3
  ): Promise<boolean> {
    if (this.currentDisplay === 'world') {
      throw new Error('World already started')
    }

    this.currentDisplay = 'world'
    const finalStartPosition = startPosition ?? new Vec3(0, 64, 0)

    this.worldView = new WorldView(world, renderDistance, finalStartPosition)
    this.worldView.isPlayground = this.inWorldRenderingConfig.isPlayground

    const displayWorldOptions: DisplayWorldOptions = {
      version: this.resourcesManager?.currentConfig?.version ?? '1.20.4',
      worldView: this.worldView as unknown as WorldViewWorker,
      inWorldRenderingConfig: this.inWorldRenderingConfig,
      playerStateReactive,
      rendererState: this.rendererState,
      nonReactiveState: this.nonReactiveState,
      resourcesManager: this.resourcesManager! as unknown as ResourcesManagerTransferred
    }

    this.onBeforeWorldStart?.()
    let promise: Promise<void> | undefined
    if (this.backend) {
      const result = this.backend.startWorld(displayWorldOptions)
      if (result && typeof result.then === 'function') {
        promise = result
      }
    }

    this.currentState = { method: 'startWorld', args: [displayWorldOptions] }

    await promise
    // adaptive pacing (renderer, maybe in the render worker) lowers / restores the render distance through rendererState
    const worldView = this.worldView
    const rendererState = this.rendererState
    this.unsubscribeViewDistanceLimit?.()
    this.unsubscribeViewDistanceLimit = subscribeKey(rendererState.world, 'viewDistanceLimit', limit => {
      if (this.worldView === worldView) worldView.setViewDistanceLimit(limit)
    })
    this.unsubscribeGraphicsLost?.()
    this.unsubscribeGraphicsLost = subscribeKey(rendererState, 'graphicsLost', reason => {
      if (reason && this.worldView === worldView) this.onGraphicsLost?.(reason)
    })
    this.resolveWorldReady()
    this.onWorldStart?.()
    return !!promise
  }

  /**
   * Start the main-menu background (3D scene behind UI).
   */
  startMenuBackground(menuBackgroundOptions?: MenuBackgroundOptions): void {
    if (this.currentDisplay === 'menu') return

    const merged: MenuBackgroundOptions = {
      reducedMotion: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
      ...this.menuBackgroundOptions,
      ...menuBackgroundOptions,
      resourcesManager: menuBackgroundOptions?.resourcesManager ?? this.resourcesManager
    }

    if (this.backend) {
      this.currentDisplay = 'menu'
      this.backend.startMenuBackground(merged)
    }

    this.currentState = { method: 'startMenuBackground', args: [merged] }
  }

  /**
   * Reset the backend.
   */
  resetBackend(cleanState = false): void {
    this.disconnectBackend(cleanState)
    if (this.backendLoader) {
      void this.loadBackend(this.backendLoader)
    }
  }

  /**
   * Disconnect the backend.
   */
  disconnectBackend(cleanState = false): void {
    this.backendLoadId++
    if (cleanState) {
      this.currentState = undefined
      this.currentDisplay = null
      this.worldView = undefined
    }

    if (this.backend) {
      this.backend.disconnect()
      this.backend = undefined
    }

    this.currentDisplay = null
    this.initWorldReadyPromise()
    this.rendererState = proxy(getDefaultRendererState().reactive)
    this.nonReactiveState = getDefaultRendererState().nonReactive
  }

  /**
   * Update camera position and rotation.
   */
  updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void {
    this.backend?.updateCamera(pos, yaw, pitch, options)
  }

  /**
   * Set rendering active/paused.
   */
  setRendering(rendering: boolean): void {
    this.backend?.setRendering(rendering)
  }

  /**
   * Start world with bot (convenience method).
   */
  async startWithBot(bot: any, renderDistance: number): Promise<void> {
    await this.startWorld(bot.world, renderDistance)
    if (this.worldView) {
      // Listen to bot events if worldView supports it
      if (typeof (this.worldView as any).listenToBot === 'function') {
        ;(this.worldView as any).listenToBot(bot)
      }
    }
  }

  /**
   * Destroy all resources including resource manager.
   */
  destroyAll(): void {
    this.disconnectBackend(true)
    if (this.resourcesManager && typeof (this.resourcesManager as any).destroy === 'function') {
      ;(this.resourcesManager as any).destroy()
    }
  }

  /**
   * Get utility methods.
   */
  get utils() {
    const backend = this.backend
    return {
      async waitingForChunks(): Promise<void> {
        if ((backend as any)?.worldState?.allChunksLoaded) return

        return new Promise<void>(resolve => {
          const interval = setInterval(() => {
            if ((backend as any)?.worldState?.allChunksLoaded) {
              clearInterval(interval)
              resolve()
            }
          }, 100)
        })
      }
    }
  }

  /**
   * Destroy the viewer and cleanup resources.
   */
  destroy(): void {
    this.disconnectBackend(true)
  }
}
