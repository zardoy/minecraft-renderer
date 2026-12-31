import * as THREE from 'three'
import { subscribeKey } from 'valtio/utils'
import type { DisplayWorldOptions } from '../graphicsBackend/types'
import type { WorldView } from '../worldView'
import { SceneOrigin } from './sceneOrigin'
import { ThreeJsSound, type ThreeJsSoundHost } from './threeJsSound'
import { isThirdPersonPerspective, placeThirdPersonCamera, resetThirdPersonCamera, THIRD_PERSON_DISTANCE } from './thirdPersonCamera'

type PageSoundOptions = Pick<DisplayWorldOptions, 'inWorldRenderingConfig' | 'playerStateReactive'> & { worldView: Pick<WorldView, 'on' | 'off'> }

/**
 * World sounds for a renderer in a worker: there is no AudioContext in workers, so they play on the page.
 * A camera that draws nothing follows the same `updateCamera` calls the worker gets, and the sounds are heard from it.
 */
export class PageSound implements ThreeJsSoundHost {
  readonly camera = new THREE.PerspectiveCamera()
  readonly cameraWorldPos = { x: 0, y: 0, z: 0 }
  readonly onWorldSwitched: Array<() => void> = []
  readonly system: ThreeJsSound
  private readonly scene = new THREE.Scene()
  readonly sceneOrigin = new SceneOrigin(this.scene)
  /** At the eye, turned by yaw and pitch; the camera inside it is moved away in third person. */
  private readonly cameraContainer = new THREE.Object3D()
  private readonly unsubscribe: Array<() => void> = []
  private frameRequest: number | undefined

  constructor(private readonly options: PageSoundOptions) {
    this.cameraContainer.rotation.order = 'YXZ'
    this.cameraContainer.add(this.camera)
    this.scene.add(this.cameraContainer)
    this.system = new ThreeJsSound(this)

    const handleWorldSwitch = () => {
      for (const fn of this.onWorldSwitched) fn()
    }
    options.worldView.on('onWorldSwitch', handleWorldSwitch)
    this.unsubscribe.push(() => options.worldView.off('onWorldSwitch', handleWorldSwitch))
    this.frameRequest = requestAnimationFrame(this.tick)
  }

  onReactiveConfigUpdated(key: 'volume', callback: (value: number) => void): void {
    const config = this.options.inWorldRenderingConfig
    callback(config[key])
    this.unsubscribe.push(subscribeKey(config, key, callback))
  }

  /** `pos` is the player's feet, as in `GraphicsBackend.updateCamera`; null only turns. */
  updateCamera(pos: { x: number; y: number; z: number } | null, yaw: number, pitch: number): void {
    const { eyeHeight, perspective } = this.options.playerStateReactive
    if (pos) {
      this.cameraWorldPos.x = pos.x
      this.cameraWorldPos.y = pos.y + eyeHeight
      this.cameraWorldPos.z = pos.z
      this.sceneOrigin.update(this.cameraWorldPos.x, this.cameraWorldPos.y, this.cameraWorldPos.z)
    }
    this.cameraContainer.rotation.set(pitch, yaw, 0)
    // the full distance: only the worker knows the blocks that would bring the camera closer
    if (isThirdPersonPerspective(perspective)) placeThirdPersonCamera(this.camera, perspective, THIRD_PERSON_DISTANCE)
    else resetThirdPersonCamera(this.camera)
  }

  /** Every frame and not only on camera updates: the listener glides to a new place over the time since its last update. */
  private readonly tick = (): void => {
    this.frameRequest = requestAnimationFrame(this.tick)
    if (this.system.audioListener) this.scene.updateMatrixWorld()
  }

  dispose(): void {
    if (this.frameRequest !== undefined) cancelAnimationFrame(this.frameRequest)
    this.frameRequest = undefined
    for (const fn of this.unsubscribe) fn()
    this.unsubscribe.length = 0
    this.system.destroy()
  }
}
