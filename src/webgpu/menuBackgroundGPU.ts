import * as THREE from 'three/webgpu'

import type { MenuBackgroundView } from '../three/menuBackground/activeView'
import { ClassicMenuBackground } from '../three/menuBackground/classic'
import { resolveMenuBackgroundMode, v2OptionsFrom, type MenuBackgroundOptions } from '../three/menuBackground/types'
import { V2MenuBackground } from '../three/menuBackground/v2'
import { drawPointsAsSprites } from './pointSprites'

/**
 * The menu background: the scenes of the WebGL one (`src/three/menuBackground`), drawn by three's WebGPU renderer.
 * 'worldBlocks' (library option, not in the settings) is a WebGL world: V2 is shown instead.
 */
export class MenuBackgroundGPU {
  private readonly abortController = new AbortController()
  private readonly view: MenuBackgroundView
  private lastFrameTime = 0

  constructor(
    private readonly renderer: THREE.WebGPURenderer,
    options: MenuBackgroundOptions
  ) {
    const host = {
      canvas: renderer.domElement,
      renderer: { setClearColor: (color: THREE.ColorRepresentation) => renderer.setClearColor(new THREE.Color(color)) }
    }
    this.view =
      resolveMenuBackgroundMode(options) === 'classic'
        ? new ClassicMenuBackground(host)
        : new V2MenuBackground(host, { ...v2OptionsFrom(options), separateBlockTextures: true }, this.abortController.signal)

    const points: THREE.Points[] = []
    this.view.scene.traverse(object => {
      if (object instanceof THREE.Points) points.push(object)
    })
    for (const object of points) drawPointsAsSprites(object)
  }

  /** The V2 scene while it runs, for the settings that apply at once. */
  get v2(): V2MenuBackground | undefined {
    return this.view instanceof V2MenuBackground ? this.view : undefined
  }

  get scene(): THREE.Scene {
    return this.view.scene
  }

  get camera(): THREE.PerspectiveCamera {
    return this.view.camera
  }

  async start(): Promise<void> {
    await this.view.init()
  }

  setSize(width: number, height: number, pixelRatio: number): void {
    this.renderer.setPixelRatio(pixelRatio)
    this.renderer.setSize(width, height, false)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  render(now: number): void {
    const seconds = this.lastFrameTime ? Math.min((now - this.lastFrameTime) / 1000, 0.05) : 0
    this.lastFrameTime = now
    this.view.update(seconds, false)
    this.renderer.render(this.view.scene, this.view.camera)
  }

  dispose(): void {
    this.abortController.abort()
    this.view.dispose()
    this.renderer.dispose()
  }
}
