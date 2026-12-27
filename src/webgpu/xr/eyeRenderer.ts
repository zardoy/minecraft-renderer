/** Draws the world for the eyes of a headset: every eye like a frame of its own (cull, sort, draw), then copied to its place in the headset. */

import * as THREE from 'three/webgpu'
import type { WorldRendererWebGPU } from '../worldRendererWebGPU'
import { EyePresenter } from './eyePresenter'
import { reverseDepthProjection } from './xrMath'
import type { XrEye } from './xrSource'

/** What is drawn after the world, over it (waypoints). */
type EyeWorld = Pick<WorldRendererWebGPU, 'documentRenderer' | 'camera' | 'cameraContainer' | 'waypoints'>

/** Camera whose matrices come from the headset: nothing may recompute them from a field of view. */
export function createEyeCamera(near: number, far: number): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(75, 1, near, far)
  camera.name = 'vr eye'
  camera.matrixAutoUpdate = false
  camera.matrixWorldAutoUpdate = false
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem
  // as three marks a camera it has prepared for a reversed depth buffer: it leaves this one alone then
  ;(camera as any)._reversedDepth = true
  return camera
}

/** `space`: from the headset's space to the scene. */
export function placeEyeCamera(camera: THREE.PerspectiveCamera, eye: Pick<XrEye, 'pose' | 'projection'>, space: THREE.Matrix4): void {
  camera.matrixWorld.fromArray(eye.pose as number[]).premultiply(space)
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert()
  camera.projectionMatrix.fromArray(reverseDepthProjection(eye.projection))
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
}

/** The game's camera follows the head (sounds, sky): halfway between the eyes, with the turn of the first one. */
export function placeHead(camera: THREE.Object3D, eyes: Array<Pick<XrEye, 'pose'>>): void {
  const matrix = new THREE.Matrix4()
  const position = new THREE.Vector3()
  for (const eye of eyes) position.add(new THREE.Vector3().setFromMatrixPosition(matrix.fromArray(eye.pose as number[])))
  camera.position.copy(position.divideScalar(eyes.length))
  camera.quaternion.setFromRotationMatrix(matrix.fromArray(eyes[0]!.pose as number[]))
}

export class EyeRenderer {
  private readonly presenter: EyePresenter
  /** One for both eyes: an eye is copied before the next is drawn. */
  private readonly target: THREE.RenderTarget
  private readonly cameras: THREE.PerspectiveCamera[] = []

  constructor(
    private readonly world: EyeWorld,
    format: string
  ) {
    const { renderer } = world.documentRenderer
    this.presenter = new EyePresenter((renderer.backend as any).device, format)
    const depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType)
    this.target = new THREE.RenderTarget(1, 1, { depthTexture, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter })
    this.target.texture.name = 'vr eye'
  }

  draw(eyes: XrEye[]): void {
    const { documentRenderer, cameraContainer, waypoints } = this.world
    const { renderer } = documentRenderer
    cameraContainer.updateWorldMatrix(true, false)
    const { near, far } = documentRenderer.camera
    const previousTarget = renderer.getRenderTarget()
    try {
      for (const [i, eye] of eyes.entries()) {
        const camera = (this.cameras[i] ??= createEyeCamera(near, far))
        placeEyeCamera(camera, eye, cameraContainer.matrixWorld)
        // the size of the eye, not of its texture; does nothing while it stays the same
        this.target.setSize(eye.viewport.width, eye.viewport.height)
        renderer.setRenderTarget(this.target)
        documentRenderer.renderFrame(undefined, camera)
        waypoints.render(camera)
        this.presenter.present((renderer.backend as any).get(this.target.texture).texture, eye)
      }
    } finally {
      renderer.setRenderTarget(previousTarget)
    }
  }

  dispose(): void {
    this.target.depthTexture?.dispose()
    this.target.dispose()
  }
}
