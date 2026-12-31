/**
 * Graphics Backend Base - Shared functionality for Three.js backends.
 *
 * Contains common backend methods and utilities used by both single-thread
 * and off-thread implementations.
 */

import * as THREE from 'three'
import { Vec3 } from 'vec3'
import type { GraphicsBackend, GraphicsInitOptions, DisplayWorldOptions, UpdateCameraOptions } from '../graphicsBackend'
import { createWorkerProxy, restoreTransferred } from '../lib/workerProxy'
import { ResourcesManager } from '../resourcesManager'
import { FrameTimingCollector } from '../lib/frameTimingCollector'
import { WorldRendererThree } from './worldRendererThree'
import { getEffectMethods } from '../three/effectMethods'
import { DocumentRenderer, ThreeRendererMainData } from './documentRenderer'
import { isWebWorker } from '../lib/simpleUtils'
import { startWorldTuning } from '../three/frameTuning'
import { MenuBackgroundRenderer } from './menuBackground/renderer'
import type { MenuBackgroundOptions } from '../three/menuBackground/types'
import { WorldViewWorker } from '../worldView'

// Disable Three.js color management for compatibility
THREE.ColorManagement.enabled = false
// Enable Three.js in global scope for debugging
globalThis.THREE = THREE

/**
 * Get backend methods from world renderer instance.
 */
export const getBackendMethods = (worldRenderer: WorldRendererThree): any => {
  return {
    updateMap: worldRenderer.entities.updateMap.bind(worldRenderer.entities),
    updateCustomBlock: worldRenderer.updateCustomBlock.bind(worldRenderer),
    getBlockInfo: worldRenderer.getBlockInfo.bind(worldRenderer),
    playEntityAnimation: worldRenderer.entities.playAnimation.bind(worldRenderer.entities),
    damageEntity: worldRenderer.entities.handleDamageEvent.bind(worldRenderer.entities),
    updatePlayerSkin: worldRenderer.entities.updatePlayerSkin.bind(worldRenderer.entities),
    setPlayerVoiceState: worldRenderer.entities.setPlayerVoiceState.bind(worldRenderer.entities),
    applyTemporaryPlayerSkinOverride: worldRenderer.entities.applyTemporaryPlayerSkinOverride.bind(worldRenderer.entities),
    changeHandSwingingState: worldRenderer.changeHandSwingingState.bind(worldRenderer),
    reloadWorld: worldRenderer.reloadWorld.bind(worldRenderer),
    updateEntityModel: worldRenderer.entities.updateEntityModel.bind(worldRenderer.entities),
    playEntityModelAnimation: worldRenderer.entities.playEntityModelAnimation.bind(worldRenderer.entities),
    addMedia: worldRenderer.media.addMedia.bind(worldRenderer.media),
    destroyMedia: worldRenderer.media.destroyMedia.bind(worldRenderer.media),
    setControlMode: worldRenderer.media.setControlMode.bind(worldRenderer.media),
    setVideoPlaying: worldRenderer.media.setVideoPlaying.bind(worldRenderer.media),
    setVideoSeeking: worldRenderer.media.setVideoSeeking.bind(worldRenderer.media),
    setVideoVolume: worldRenderer.media.setVideoVolume.bind(worldRenderer.media),
    setVideoSpeed: worldRenderer.media.setVideoSpeed.bind(worldRenderer.media),
    handleUserClick: worldRenderer.media.handleUserClick.bind(worldRenderer.media),
    addSectionAnimation(id: string, animation: (typeof worldRenderer.sectionsOffsetsAnimations)[string]) {
      worldRenderer.sectionsOffsetsAnimations[id] = animation
    },
    removeSectionAnimation(id: string) {
      delete worldRenderer.sectionsOffsetsAnimations[id]
    },
    shakeFromDamage: worldRenderer.cameraShake.shakeFromDamage.bind(worldRenderer.cameraShake),
    onPageInteraction: worldRenderer.media.onPageInteraction.bind(worldRenderer.media),
    // Fireworks methods
    explodeFirework: worldRenderer.fireworksLegacy.explode.bind(worldRenderer.fireworksLegacy),
    explodeFireworkFacingCamera: worldRenderer.fireworksLegacy.explodeFacingCamera.bind(worldRenderer.fireworksLegacy),
    addWaypoint: worldRenderer.waypoints.addWaypoint.bind(worldRenderer.waypoints),
    removeWaypoint: worldRenderer.waypoints.removeWaypoint.bind(worldRenderer.waypoints),
    // Cinematic script methods
    startCinimaticScript: worldRenderer.cinimaticScript.startScript.bind(worldRenderer.cinimaticScript),
    stopCinimaticScript: worldRenderer.cinimaticScript.stopScript.bind(worldRenderer.cinimaticScript),
    launchFirework: worldRenderer.fireworks.launchFirework.bind(worldRenderer.fireworks),
    // New method for updating skybox
    setSkyboxImage: worldRenderer.skyboxRenderer.setSkyboxImage.bind(worldRenderer.skyboxRenderer),
    ...getEffectMethods(worldRenderer),
    async loadGeometryExport(exportData: any) {
      // Import dynamically to avoid circular dependencies
      const { applyWorldGeometryExport } = await import('./worldGeometryExport')
      return applyWorldGeometryExport(worldRenderer, exportData)
    },
    /**
     * Debug: meshes every section again from what the world worker has now and returns how many there are. With `debugMeshSignatures`, compare
     * `signatures` before and after: a section whose mesh changes was showing a stale mesh.
     */
    remeshAllSectionsForDebug: worldRenderer.remeshAll.bind(worldRenderer),
    /** What the sections on the screen are made of and what the workers are doing (see `WorldRendererCommon.getSectionsDebugState`). */
    getSectionsDebugState: worldRenderer.getSectionsDebugState.bind(worldRenderer),
    getChunksDebugState() {
      const loadedSectionsChunks: Record<string, true> = {}
      for (const sectionPos of Object.keys(worldRenderer.sectionObjects)) {
        const [x, , z] = sectionPos.split(',').map(Number)
        loadedSectionsChunks[`${x},${z}`] = true
      }
      return {
        loadedSectionsChunks,
        loadedChunks: { ...worldRenderer.loadedChunks },
        finishedChunks: { ...worldRenderer.finishedChunks }
      }
    }
  }
}

export type ThreeJsBackendMethods = ReturnType<typeof getBackendMethods>

/**
 * Restorers for transferring objects to workers.
 */
const initOptionsRestorers = [
  // WorldDataEmitterWorker
]

/**
 * Call mods method helper.
 */
export const callModsMethod = (method: string, ...args: any[]) => {
  for (const mod of Object.values((globalThis.loadedMods ?? {}) as Record<string, any>)) {
    try {
      mod.threeJsBackendModule?.[method]?.(...args)
    } catch (err) {
      const errorMessage = `[mod three.js] Error calling ${method} on ${mod.name}: ${err}`
      throw new Error(errorMessage)
    }
  }
}

/**
 * Creates the base graphics backend with core functionality.
 */
export const createGraphicsBackendBase = () => {
  // Private state
  let initOptions!: GraphicsInitOptions
  let documentRenderer: DocumentRenderer | null = null
  let stopTuning: (() => void) | undefined
  let menuBackgroundRenderer: MenuBackgroundRenderer | null = null
  let worldRenderer: WorldRendererThree | null = null
  let frameTimingCollector: FrameTimingCollector | null = null

  const init = (initOptionsArg: GraphicsInitOptions, mainData?: ThreeRendererMainData) => {
    if (initOptionsArg.hello) {
      console.log('Thanks for using minecraft-renderer project: one of the most performant Minecraft world renderers for the web!')
    }

    if (isWebWorker) {
      initOptions = restoreTransferred(initOptionsArg, initOptionsRestorers, globalThis as unknown as Worker)
    } else {
      initOptions = initOptionsArg
    }

    documentRenderer = new DocumentRenderer(initOptions, mainData?.canvas)
    ;(globalThis as any).renderer = documentRenderer.renderer
    ;(globalThis as any).documentRenderer = documentRenderer
    ;(globalThis as any).threeJsBackend = backend

    callModsMethod('default', backend)
  }

  const startMenuBackground = async (menuBackgroundStartOptions?: MenuBackgroundOptions) => {
    if (!documentRenderer) throw new Error('Document renderer not initialized')

    if (worldRenderer) {
      worldRenderer.destroy()
      worldRenderer = null
      frameTimingCollector = null
      ;(globalThis as any).world = undefined
      ;(globalThis as any).frameTimingCollector = undefined
    }

    if (menuBackgroundRenderer) {
      menuBackgroundRenderer.dispose()
      menuBackgroundRenderer = null
    }

    const mergedOptions: MenuBackgroundOptions = {
      ...initOptions.config.menuBackground,
      ...menuBackgroundStartOptions
    }
    menuBackgroundRenderer = new MenuBackgroundRenderer(documentRenderer, { ...initOptions }, mergedOptions, !!process.env.SINGLE_FILE_BUILD_MODE)
    callModsMethod('menuBackgroundCreated', menuBackgroundRenderer)
    await menuBackgroundRenderer.start(mergedOptions)
    callModsMethod('menuBackgroundReady', menuBackgroundRenderer)
  }

  const startWorld = async (displayOptionsArg: DisplayWorldOptions) => {
    if (!documentRenderer) throw new Error('Document renderer not initialized')

    if (menuBackgroundRenderer) {
      menuBackgroundRenderer.dispose()
      menuBackgroundRenderer = null
    }

    if (worldRenderer) {
      worldRenderer.destroy()
      worldRenderer = null
      frameTimingCollector = null
      ;(globalThis as any).world = undefined
      ;(globalThis as any).frameTimingCollector = undefined
    }

    const displayOptionsRestorers = [ResourcesManager, WorldViewWorker]
    const displayOptions: DisplayWorldOptions = isWebWorker
      ? restoreTransferred(displayOptionsArg, displayOptionsRestorers, globalThis as unknown as Worker)
      : displayOptionsArg

    documentRenderer.nonReactiveState = displayOptions.nonReactiveState
    // Set resourcesManager globally for world rendering
    ;(globalThis as any).resourcesManager = displayOptions.resourcesManager

    worldRenderer = new WorldRendererThree(documentRenderer.renderer, initOptions, displayOptions)

    if (!isWebWorker) {
      const vrWorldRenderer = worldRenderer
      const vrDocumentRenderer = documentRenderer
      void import('./world/vr').then(({ initVR }) => initVR(vrWorldRenderer, vrDocumentRenderer)).catch(err => console.error('Failed to init VR', err))
    }

    await worldRenderer.worldReadyPromise

    frameTimingCollector = displayOptions.inWorldRenderingConfig.enableDebugOverlay ? new FrameTimingCollector(displayOptions.nonReactiveState) : null
    ;(globalThis as any).frameTimingCollector = frameTimingCollector

    const originalRender = documentRenderer.render

    documentRenderer.render = function (sizeChanged: boolean) {
      originalRender.call(this, sizeChanged)
      frameTimingCollector?.markFrameStart()

      if (!displayOptions.inWorldRenderingConfig.paused) {
        worldRenderer?.render(sizeChanged, documentRenderer?.frameTime)
      }

      frameTimingCollector?.markFrameEnd()
      frameTimingCollector?.markFrameDisplay()
    }

    documentRenderer.inWorldRenderingConfig = displayOptions.inWorldRenderingConfig
    ;(globalThis as any).world = worldRenderer

    // compact Auto smoothness / resolution line in the advanced stats: first line of the main-thread debug pane; off-thread the main side
    // appends nonReactiveState.world.pacingInfo to its chunks pane
    const tunedDocument = documentRenderer
    const statusText = () => tunedDocument.pacingStatusText()
    worldRenderer.pacingStatusText = statusText
    stopTuning?.()
    stopTuning = startWorldTuning(tunedDocument.tuning, worldRenderer, displayOptions, statusText, () => (initOptions.config.statsVisible ?? 0) > 1)

    callModsMethod('worldReady', worldRenderer)
  }

  const disconnect = () => {
    stopTuning?.()
    stopTuning = undefined
    if (menuBackgroundRenderer) {
      menuBackgroundRenderer.dispose()
      menuBackgroundRenderer = null
    }

    if (documentRenderer) {
      documentRenderer.dispose()
    }

    if (worldRenderer) {
      worldRenderer.destroy()
      worldRenderer = null
    }
  }

  // Public interface
  const backend: GraphicsBackend = {
    id: 'threejs',
    displayName: `three.js ${THREE.REVISION}`,
    startMenuBackground,
    startWorld,
    disconnect,
    setRendering(rendering) {
      documentRenderer!.setPaused(!rendering)
      if (worldRenderer) worldRenderer.renderingActive = rendering
    },
    getMenuBackground: () => menuBackgroundRenderer ?? undefined,
    getDebugOverlay: () => ({
      get entitiesString() {
        return worldRenderer?.entities.getDebugString()
      },
      get left() {
        return {
          'Geo Memory': worldRenderer?.chunkMeshManager.getEstimatedMemoryUsage().total ?? '-'
        }
      }
    }),
    updateCamera(pos: Vec3 | null, yaw: number, pitch: number, options?: UpdateCameraOptions) {
      // Mark camera update event for frame timing visualization
      frameTimingCollector?.markCameraUpdate(!pos)
      worldRenderer?.setFirstPersonCamera(pos, yaw, pitch, options)
    },
    get soundSystem() {
      return worldRenderer?.soundSystem
    },
    get backendMethods() {
      if (!worldRenderer) return undefined
      return getBackendMethods(worldRenderer)
    }
  }

  return {
    main: {
      init,
      backend
    },
    workerProxy() {
      return createWorkerProxy({
        init(initOptionsArg: GraphicsInitOptions, canvas: OffscreenCanvas) {
          init(initOptionsArg, { canvas })
        },
        updateSizeExternal(width: number, height: number, pixelRatio: number) {
          documentRenderer?.updateSizeExternal(width, height, pixelRatio)
        },
        startMenuBackground,
        startWorld,
        disconnect,
        setRendering: backend.setRendering,
        updateCamera(pos, yaw, pitch, options?: UpdateCameraOptions) {
          const posVec = pos ? new Vec3(pos.x, pos.y, pos.z) : null
          frameTimingCollector?.markCameraUpdate(!posVec)
          backend.updateCamera(posVec, yaw, pitch, options)
        },
        async callBackendMethod<K extends keyof ThreeJsBackendMethods>(
          method: K,
          ...args: Parameters<ThreeJsBackendMethods[K]>
        ): Promise<ReturnType<ThreeJsBackendMethods[K]> extends Promise<infer R> ? R : ReturnType<ThreeJsBackendMethods[K]>> {
          if (!worldRenderer) {
            throw new Error('World renderer not initialized')
          }

          const methods = getBackendMethods(worldRenderer)
          const target = methods[method]

          if (!target) {
            throw new Error(`Backend method ${String(method)} is unavailable`)
          }

          return target(...args)
        }
      })
    }
  }
}
