/**
 * VR on the WebGPU renderer: the button on the page, and the frames of a session. Outside a session it does nothing per frame.
 *
 * `?vrStandIn` in the page's address: the button starts a stand-in without a headset, two eyes side by side on the screen.
 * `?vrScale=0.25..1`: resolution of the eyes as a share of the headset's own.
 */

import * as tween from '@tweenjs/tween.js'
import * as THREE from 'three/webgpu'
import { VrUiPanel } from '../../three/world/vrUi'
import type { WorldRendererWebGPU } from '../worldRendererWebGPU'
import { EyeRenderer, placeHead } from './eyeRenderer'
import { hasWebGpuXr, openHeadset, openStandIn, type XrSource } from './xrSource'
import { XrControllers } from './xrControllers'
import { vrOffer, type VrOffer } from './vrOffer'
import { createWebGPUVrUiHost } from './vrUiHostGPU'

/** The normal frame loop, which stands still during a session. */
type PageLoop = { pause(): void; resume(): void; isRendering(): boolean }

type Running = {
  source: XrSource
  eyes: EyeRenderer
  controllers: XrControllers | undefined
  panel: VrUiPanel
  frames: number
  start: number
  lastFrame: number
}

const NEEDS_WEBGL = 'This browser has no VR for WebGPU: switch the renderer to WebGL in the settings'

export class WebGpuVr {
  private running: Running | undefined
  private starting = false
  private disposed = false
  private readonly container = document.createElement('div')
  private readonly button = document.createElement('button')
  private readonly unsubscribe: Array<() => void> = []

  constructor(
    private readonly world: WorldRendererWebGPU,
    private readonly loop: PageLoop
  ) {
    void this.showButton()
  }

  private get address(): URLSearchParams {
    return new URLSearchParams(globalThis.location?.search)
  }

  private async showButton(): Promise<void> {
    const offer = this.address.has('vrStandIn') ? 'enter' : await vrOffer(navigator, hasWebGpuXr())
    if (offer === 'none' || this.disposed) return
    this.buildButton(offer)
    const update = () => {
      const { vrSupport, foreground } = this.world.worldRendererConfig
      this.container.hidden = !vrSupport || !foreground
      this.container.style.display = this.container.hidden ? 'none' : 'flex'
    }
    this.unsubscribe.push(this.world.onReactiveConfigUpdated('vrSupport', update), this.world.onReactiveConfigUpdated('foreground', update))
    document.body.append(this.container)
  }

  private buildButton(offer: VrOffer): void {
    const look = 'padding:12px 16px;border:1px solid #fff;border-radius:4px;background:rgba(0,0,0,0.4);color:#fff;font:13px sans-serif;cursor:pointer'
    this.container.style.cssText = 'position:absolute;bottom:80px;left:0;right:0;justify-content:center;z-index:8;gap:8px'
    // the app's controls leave clicks on this id alone, as with the button of the WebGL renderer
    this.button.id = 'VRButton'
    this.button.style.cssText = look
    this.button.textContent = 'ENTER VR'
    this.button.onclick = () => {
      if (offer === 'needs-webgl') this.button.textContent = NEEDS_WEBGL
      else if (this.running) this.running.source.end()
      else void this.start()
    }
    const close = document.createElement('button')
    close.style.cssText = look
    close.textContent = 'X'
    close.onclick = () => {
      this.world.worldRendererConfig.vrSupport = false
    }
    this.container.append(this.button, close)
  }

  private async start(): Promise<void> {
    if (this.starting || this.running) return
    this.starting = true
    const { documentRenderer } = this.world
    const { renderer, camera } = documentRenderer
    const { device, context } = renderer.backend as any
    const canvasFormat: string = (navigator as any).gpu.getPreferredCanvasFormat()
    const options = { scale: this.address.get('vrScale') ?? undefined, near: camera.near, far: camera.far }
    try {
      const source = this.address.has('vrStandIn') ? openStandIn(device, context, canvasFormat, options) : await openHeadset(device, canvasFormat, options)
      if (this.disposed) source.end()
      else this.run(source)
    } catch (err: any) {
      console.error('[vr] could not start', err)
      this.ended()
      this.button.textContent = `VR did not start: ${err?.message ?? err}`
    } finally {
      this.starting = false
    }
  }

  private run(source: XrSource): void {
    const { world } = this
    const { session, space } = source
    const { renderer } = world.documentRenderer
    const controllers = session && space ? new XrControllers(session, space, world.cameraContainer) : undefined
    const rays = controllers?.rays ?? [new THREE.Object3D(), new THREE.Object3D()]
    const panel = new VrUiPanel(createWebGPUVrUiHost(renderer, world.camera, rays), world.cameraContainer)
    controllers?.start()
    const { vrUiSelector } = world.worldRendererConfig
    const ui = vrUiSelector ? document.querySelector<HTMLElement>(vrUiSelector) : null
    if (ui) panel.attach(ui)
    const now = performance.now()
    this.running = { source, eyes: new EyeRenderer(world, source.format), controllers, panel, frames: 0, start: now, lastFrame: now }
    // from here on `ended` puts everything back, also when the headset is gone already and the first frame can't be asked for
    this.loop.pause()
    world.cameraGroupVr = world.cameraContainer
    source.onEnd = this.ended
    world.reactiveState.inVrSession = true
    world.reactiveState.preventEscapeMenu = true
    this.button.textContent = 'EXIT VR'
    source.requestFrame(this.frame)
  }

  private readonly frame = (time: number, xrFrame: XRFrame | undefined): void => {
    const { running, world } = this
    if (!running) return
    const { source, eyes, controllers, panel } = running
    // first: an error in one frame must not stop the session
    source.requestFrame(this.frame)
    if (!world.active || !this.loop.isRendering()) return
    const views = source.eyes(xrFrame)
    if (views.length === 0) return
    const seconds = Math.min(Math.max((time - running.lastFrame) / 1000, 0), 0.1)
    running.lastFrame = time
    tween.update()
    world.render(() => {
      // here: whatever moved the camera this frame has done so
      placeHead(world.camera, views)
      world.camera.updateWorldMatrix(true, false)
      if (xrFrame) controllers?.update(xrFrame)
      panel.update(seconds)
      eyes.draw(views)
    })
    source.present()
    running.frames++
  }

  private readonly ended = (): void => {
    const { running, world } = this
    if (!running) return
    this.running = undefined
    const seconds = (performance.now() - running.start) / 1000
    // a headset shows no console: this is what a player can copy from the page's log afterwards
    console.info(`[vr] ${running.source.description}: ${running.frames} frames, ${(running.frames / seconds).toFixed(1)} per second`)
    running.panel.dispose()
    running.controllers?.dispose()
    running.eyes.dispose()
    world.cameraGroupVr = undefined
    world.camera.position.set(0, 0, 0)
    world.camera.quaternion.identity()
    world.reactiveState.inVrSession = false
    world.reactiveState.preventEscapeMenu = false
    this.button.textContent = 'ENTER VR'
    if (!this.disposed) this.loop.resume()
  }

  dispose(): void {
    this.disposed = true
    const { running } = this
    // at once and not when the headset answers: the renderer is about to go
    this.ended()
    if (running) {
      running.source.onEnd = undefined
      running.source.end()
    }
    for (const unsubscribe of this.unsubscribe) unsubscribe()
    this.container.remove()
  }
}
