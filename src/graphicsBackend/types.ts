/**
 * Graphics Backend Types
 *
 * Core types for the graphics backend system.
 */

import { PlayerStateReactive } from '../playerState/playerState'
import { ResourcesManagerTransferred } from '../resourcesManager'
import { WorldViewWorker } from '../worldView'
import { Vec3 } from 'vec3'
import { WorldRendererConfig } from './config'
import type { UpdateCameraOptions } from '../three/entity/interpolationPolicy'

export type { CameraMovementMode, UpdateCameraOptions } from '../three/entity/interpolationPolicy'

// ============================================================================
// Graphics Backend Configuration
// ============================================================================

export type MaybePromise<T> = Promise<T> | T

export interface SoundSystem {
  playSound: (
    position: { x: number; y: number; z: number },
    path: string,
    volume?: number,
    pitch?: number,
    timeout?: number,
    attenuationDistance?: number
  ) => void
  destroy: () => void
}

import type { MenuBackgroundOptions } from '../three/menuBackground/types'
import type { RendererStorageOptions } from './rendererDefaultOptions'
import type { MenuBackgroundRenderer } from '../webgl/menuBackground/renderer'
import type { PerformanceInstabilityFactors } from '../performanceMonitor'

/** Graphics backend configuration */
export interface GraphicsBackendConfig {
  fpsLimit?: number
  statsVisible?: number
  sceneBackground: string
  timeoutRendering?: boolean
  /** cap of the canvas pixel ratio (0 / undefined = the device ratio): phones report 3, and every pixel costs GPU time */
  maxPixelRatio?: number
  /** lower the pixel ratio while the GPU can't keep 50+ FPS, raise it back when it can (see three/adaptiveResolution.ts) */
  adaptiveResolution?: boolean
  /** cap the frame rate at 60 and lower the render distance while play stutters, raise it back when smooth (see three/adaptivePacing.ts) */
  adaptivePacing?: boolean
  /** Default options when `startMenuBackground()` is called without arguments */
  menuBackground?: MenuBackgroundOptions
}

// ============================================================================
// World Renderer Configuration
// ============================================================================

// ============================================================================
// State Types
// ============================================================================

/** Frame timing event for performance monitoring */
export interface FrameTimingEvent {
  type: 'frameStart' | 'frameEnd' | 'cameraUpdate' | 'frameDisplay'
  timestamp: number
  duration?: number
}

/** Non-reactive state for performance data */
export interface NonReactiveState {
  fps: number
  worstRenderTime: number
  avgRenderTime: number
  world: {
    chunksLoadedCount: number
    chunksTotalNumber: number
    chunksFullInfo: string
    /** Auto smoothness / Auto resolution state, one line for the advanced stats (see three/frameTuning.ts) */
    pacingInfo: string
    allChunksLoaded?: boolean
  }
  renderer: {
    timeline: {
      live: FrameTimingEvent[]
      frozen: FrameTimingEvent[]
      lastSecond: FrameTimingEvent[]
    }
  }
}

/** Renderer reactive state */
export interface RendererReactiveState {
  world: {
    chunksLoaded: Record<string, true>
    heightmaps: Record<string, Int16Array>
    allChunksLoaded: boolean
    mesherWork: boolean
    /** render distance the adaptive pacing allows now (0: no limit, the requested one); applied to the WorldView on the main thread */
    viewDistanceLimit: number
    /** Low-FPS / render instability factors (see `performanceMonitor`). */
    instabilityFactors: PerformanceInstabilityFactors
    intersectMedia: any | null
  }
  renderer: string
  /** Set when the graphics device is gone (the driver crashed or was reset) and this renderer cannot draw any more: why. */
  graphicsLost: string
  preventEscapeMenu: boolean
  /** An immersive VR session is presenting (the page HUD is on the VR panel, the crosshair has no meaning there). */
  inVrSession: boolean
}

// ============================================================================
// Player State Types
// ============================================================================

// ============================================================================
// Graphics Backend Interfaces
// ============================================================================

/** Graphics initialization options */
export interface GraphicsInitOptions<S = any> {
  config: GraphicsBackendConfig
  /** Live app options (e.g. valtio proxy); used for WebGL `gpuPreference` at context creation. */
  getRendererOptions?: () => RendererStorageOptions
  rendererSpecificSettings: S
  hello?: boolean
  callbacks: {
    displayCriticalError: (error: Error) => void
    setRendererSpecificSettings: (key: string, value: any) => void
    fireCustomEvent: (eventName: string, ...args: any[]) => void
  }
}

/** Display world options for starting world rendering */
export interface DisplayWorldOptions {
  version: string
  worldView: WorldViewWorker
  inWorldRenderingConfig: WorldRendererConfig
  playerStateReactive: PlayerStateReactive
  rendererState: RendererReactiveState
  nonReactiveState: NonReactiveState
  resourcesManager: ResourcesManagerTransferred
}

/** Graphics backend interface */
export interface GraphicsBackend {
  id: string
  displayName: string
  startMenuBackground(options?: MenuBackgroundOptions): Promise<void>
  startWorld(options: DisplayWorldOptions): Promise<void>
  disconnect(): void
  setRendering(rendering: boolean): void
  updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions): void
  soundSystem?: any
  backendMethods?: any
  getDebugOverlay?(): { entitiesString?: string; left?: Record<string, string>; right?: Record<string, string> }
  /** Active main-menu background, when `currentDisplay === 'menu'`. */
  getMenuBackground?(): Pick<MenuBackgroundRenderer, 'v2' | 'scene' | 'camera'> | undefined
}

/** Graphics backend loader function type */
export type GraphicsBackendLoader = ((options: GraphicsInitOptions) => MaybePromise<GraphicsBackend>) & {
  id: string
  displayName?: string
  description?: string
}

// ============================================================================
// World View Interface
// ============================================================================

/** World view interface for type compatibility */
export interface WorldViewLike {
  isPlayground?: boolean
  addWaitTime?: number
  loadedChunks: Record<string, boolean>
  init(pos: Vec3): Promise<void>
  setBlockStateId(pos: Vec3, stateId: number): void
  unloadAllChunks(): void
  emit(event: string, ...args: any[]): boolean
  on(event: string, callback: (...args: any[]) => void): void
}
