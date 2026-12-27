import * as THREE from 'three'

/** What the scenes need of the renderer that draws them: both the WebGL and the WebGPU one fit. */
export interface MenuBackgroundHost {
  readonly canvas: { width: number; height: number }
  readonly renderer: { setClearColor(color: THREE.ColorRepresentation): void }
}

/** Contract for a main-menu background implementation (classic cubemap, v2 scene, etc.). */
export interface MenuBackgroundView {
  readonly scene: THREE.Scene
  readonly camera: THREE.PerspectiveCamera
  init(): Promise<void>
  update(dt: number, sizeChanged: boolean): void
  dispose(): void
}

export function resizeMenuBackgroundCamera(camera: THREE.PerspectiveCamera, canvas: { width: number; height: number }) {
  camera.aspect = canvas.width / canvas.height
  camera.updateProjectionMatrix()
}
