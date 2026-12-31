import type * as THREE from 'three'
import type { WorldRendererConfig } from '../graphicsBackend'
import type { WorldRendererThree } from '../webgl/worldRendererThree'

/** What the hand is drawn with: the WebGLRenderer, or the WebGPURenderer of the WebGPU backend. */
export type HandRenderer = {
  autoClear: boolean
  clearDepth(): void
  setViewport(x: number, y: number, width: number, height: number): void
  render(scene: THREE.Object3D, camera: THREE.Camera): unknown
  getSize(target: THREE.Vector2): THREE.Vector2
}

/** The world renderer members the hand reads (held items, player state, camera rotation, item meshes). */
export type HoldingBlockHost = Pick<
  WorldRendererThree,
  'displayOptions' | 'playerStateReactive' | 'onReactivePlayerStateUpdated' | 'cameraShake' | 'entities' | 'resourcesManager' | 'getItemRenderData'
>

export interface IHoldingBlock {
  ready: boolean
  holdingBlock: THREE.Object3D | undefined
  config: WorldRendererConfig
  isSwinging: boolean

  render(originalCamera: THREE.PerspectiveCamera, renderer: HandRenderer, ambientLight: THREE.AmbientLight, directionalLight: THREE.DirectionalLight): void
  startSwing(): void
  stopSwing(): void
  updateItem(): void
  playBlockSwapAnimation(forceState: 'appeared' | 'disappeared'): Promise<boolean>
  dispose(): void
}
