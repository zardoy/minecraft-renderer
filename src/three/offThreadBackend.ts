import type { GraphicsBackend, GraphicsInitOptions } from '../graphicsBackend'
import { useWorkerProxy, deepPrepareForTransfer, findProblemTransfer } from '../lib/workerProxy'
import { sendMcDataToRenderWorker } from '../lib/worldrendererCommon'
import { handInlinedWorkers } from '../lib/inlinedWorkers'
import { dynamicMcDataFiles } from '../lib/buildSharedConfig.mjs'
import { addNewStat, MC_RENDERER_DEBUG_OVERLAY_CLASS, removeStat } from '../lib/ui/newStats'
import type { MenuBackgroundOptions } from './menuBackground/types'
import { MENU_BACKGROUND_MC_VERSION } from './menuBackground/shared'
import type { createGraphicsBackendBase, ThreeJsBackendMethods } from '../webgl/graphicsBackendBase'
import { timelineSize, WORKER_FRAME_TIMES } from './frameStats'
import { addCanvasForWorker } from './pageCanvas'
import { FrameTimeline } from '../lib/ui/frameTimeline'
import type { WorldView } from '../worldView'
import { PageSound } from './pageSound'

type WorkerType = ReturnType<ReturnType<typeof createGraphicsBackendBase>['workerProxy']>

/** What differs between the renderers that run in a worker; the page side of all of them is `createOffThreadBackend`. */
export type OffThreadBackendSpec = {
  id: string
  displayName: string
  startWorker(onMessage: (data: any) => void): Worker
}

/**
 * Page side of a renderer in a worker: owns the canvas element, forwards the backend calls and the world's events to the worker, and draws
 * the stats the worker reports. `initResult` is what the worker's `init` answers (only a renderer whose `init` is async answers at all).
 */
export const createOffThreadBackend = (initOptions: GraphicsInitOptions, spec: OffThreadBackendSpec) => {
  const workerSideChannel = {
    onMessage: (_data: unknown) => {}
  }
  let frameTimeline: FrameTimeline | undefined
  let stopFrameTimeline = () => {}
  let clearChunksStat = () => {}
  let sound: PageSound | undefined
  const worker = spec.startWorker(data => {
    if (data?.type === WORKER_FRAME_TIMES) {
      frameTimeline?.addFrames(data.frames)
      return
    }
    workerSideChannel.onMessage(data)
  })
  handInlinedWorkers(worker)
  const proxy = useWorkerProxy<WorkerType>(worker)
  const canvas = addCanvasForWorker()
  canvas.onSizeChanged((w, h) => {
    proxy.updateSizeExternal(w, h, window.devicePixelRatio || 1)
  })

  const preparedInitOptions = deepPrepareForTransfer(initOptions, worker)
  let initResult: PromiseLike<unknown>
  try {
    initResult = proxy.init(preparedInitOptions, canvas.canvas) as unknown as PromiseLike<unknown>
  } catch (err) {
    findProblemTransfer(preparedInitOptions)
    throw err
  }

  const backendMethodsProxy = new Proxy({} as ThreeJsBackendMethods, {
    get(_target, prop) {
      if (typeof prop !== 'string') {
        return undefined
      }
      return async (...args: any[]) => proxy.callBackendMethod(prop as any, ...args)
    }
  })

  const backend: GraphicsBackend = {
    id: spec.id,
    displayName: spec.displayName,
    async startMenuBackground(menuBackgroundStartOptions?: MenuBackgroundOptions) {
      const mcData = menuBackgroundStartOptions?.resourcesManager?.currentResources?.mcData
      if (mcData) {
        const workerThreeSendData = {
          ...dynamicMcDataFiles,
          items: 'itemsArray',
          entities: 'entitiesArray'
        }
        await sendMcDataToRenderWorker(worker, MENU_BACKGROUND_MC_VERSION, workerThreeSendData, mcData)
      }
      const prepared = deepPrepareForTransfer(menuBackgroundStartOptions ?? {}, worker)
      try {
        await proxy.startMenuBackground(structuredClone(prepared))
      } catch (err) {
        findProblemTransfer(prepared)
        throw err
      }
    },
    async startWorld(options) {
      const worldView = options.worldView as unknown as WorldView
      sound?.dispose()
      sound = new PageSound({ worldView, inWorldRenderingConfig: options.inWorldRenderingConfig, playerStateReactive: options.playerStateReactive })
      workerSideChannel.onMessage = (data: any) => {
        if (data?.type !== 'reloadLoadedChunks' && data?.type !== 'generateLand' && data?.type !== 'blockEntities') return
        worldView.handleRequest(data).catch(err => {
          console.error(`[Renderer] ${data.type} failed:`, err)
        })
      }

      const workerThreeSendData = {
        ...dynamicMcDataFiles,
        items: 'itemsArray',
        entities: 'entitiesArray'
      }
      await sendMcDataToRenderWorker(worker, options.version, workerThreeSendData, options.resourcesManager.currentResources.mcData)
      console.log('mc data sent to three worker')

      options.inWorldRenderingConfig['__syncToWorker'] = true

      if (options.playerStateReactive) {
        options.playerStateReactive['__syncToWorker'] = true
      }

      if (options.rendererState) {
        options.rendererState['__syncFromWorker'] = true
      }
      if (options.nonReactiveState) {
        options.nonReactiveState['__syncFromWorker'] = true
      }
      options.nonReactiveState['__syncFromWorkerInterval'] = 200
      const prepared = deepPrepareForTransfer(options, worker)
      let failure: { error?: string } | undefined
      try {
        failure = (await proxy.startWorld(structuredClone(prepared))) as typeof failure
        console.log('startWorld done')
      } catch (err) {
        findProblemTransfer(prepared)
        throw err
      }
      if (failure?.error) throw new Error(failure.error)
      proxy.updateSizeExternal(canvas.size.width, canvas.size.height, window.devicePixelRatio || 1)

      // the same FPS bar as the main-thread renderer, fed with the frames the render worker measures; a thin outline marks it as off-thread
      stopFrameTimeline()
      const denseMode = process.env.NODE_ENV === 'production' || window.innerHeight < 500
      const { width, height } = timelineSize(denseMode)
      frameTimeline = new FrameTimeline(width, height)
      const statsContainer = document.getElementById('corner-indicator-stats')
      Object.assign(frameTimeline.dom.style, {
        position: statsContainer ? 'relative' : 'absolute',
        top: '0',
        right: '0',
        zIndex: '1',
        opacity: '0.8',
        outline: '1px solid rgba(96, 165, 250, 0.9)',
        outlineOffset: '-1px'
      })
      frameTimeline.dom.title = 'Frames of the off-thread renderer (render worker)'
      ;(statsContainer ?? document.body).appendChild(frameTimeline.dom)
      const onResize = () => {
        const size = timelineSize(denseMode)
        frameTimeline?.resize(size.width, size.height)
      }
      window.addEventListener('resize', onResize)
      const visibilityTimer = setInterval(() => {
        frameTimeline?.setVisible((initOptions.config.statsVisible ?? 0) > 0)
        options.nonReactiveState.fps = 0
      }, 200)
      stopFrameTimeline = () => {
        clearInterval(visibilityTimer)
        window.removeEventListener('resize', onResize)
        frameTimeline?.dom.remove()
        frameTimeline = undefined
      }

      const chunksStat = addNewStat('downloaded-chunks', 100, 140, 20, {
        className: MC_RENDERER_DEBUG_OVERLAY_CLASS
      })
      clearChunksStat()
      const chunksStatTimer = setInterval(() => {
        const advanced = (initOptions.config.statsVisible ?? 0) > 1
        chunksStat.setVisibility(advanced)
        if (advanced) {
          const { chunksFullInfo, pacingInfo } = options.nonReactiveState.world
          chunksStat.updateText(pacingInfo ? `${chunksFullInfo}\n${pacingInfo}` : chunksFullInfo)
        }
      }, 200)
      clearChunksStat = () => {
        clearInterval(chunksStatTimer)
        removeStat('downloaded-chunks')
      }
    },
    disconnect() {
      stopFrameTimeline()
      clearChunksStat()
      sound?.dispose()
      sound = undefined
      canvas.destroy()
      proxy.disconnect()
      worker.terminate()
    },
    setRendering(rendering) {
      proxy.setRendering(rendering)
    },
    updateCamera(pos, yaw, pitch, options) {
      sound?.updateCamera(pos, yaw, pitch)
      proxy.updateCamera(pos ? { x: pos.x, y: pos.y, z: pos.z } : null, yaw, pitch, options)
    },
    get soundSystem() {
      return sound?.system
    },
    backendMethods: backendMethodsProxy
  }

  return { backend, worker, proxy, initResult }
}
