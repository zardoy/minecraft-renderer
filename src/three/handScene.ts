import * as THREE from 'three'

/**
 * The scene the first-person hand is drawn in, kept between frames with lights that copy the world's lights every frame.
 *
 * The hand used to be drawn in a new THREE.Scene with clones of the world lights on every frame. A new scene is a new lights state for
 * three.js, so the held item's program was looked up again (program parameters + cache key) on every frame: ~10 % of the main thread
 * on a Mali-G57 phone. A cloned directional light also has a new shadow, so with shadows on a new shadow map was allocated every frame.
 */
export class HandScene {
  readonly scene = new THREE.Scene()
  private readonly ambient = new THREE.AmbientLight()
  private readonly directional = new THREE.DirectionalLight()
  private content: THREE.Object3D | undefined
  private readonly viewerSize = new THREE.Vector2()

  constructor() {
    this.scene.name = 'hand'
    this.scene.add(this.ambient, this.directional)
    // like the clone before: the target is not in the scene, its world matrix is copied from the world light's target
    this.directional.target.matrixAutoUpdate = false
    this.directional.target.matrixWorldAutoUpdate = false
  }

  /** Puts `content` (the hand / item group, which can be replaced) in the scene and copies the world lights. */
  prepare(content: THREE.Object3D, ambientLight: THREE.AmbientLight, directionalLight: THREE.DirectionalLight): THREE.Scene {
    if (this.content !== content) {
      if (this.content?.parent === this.scene) this.scene.remove(this.content)
      this.content = content
    }
    if (content.parent !== this.scene) this.scene.add(content)
    copyLight(this.ambient, ambientLight)
    copyLight(this.directional, directionalLight)
    this.directional.target.matrixWorld.copy(directionalLight.target.matrixWorld)
    this.directional.castShadow = directionalLight.castShadow
    if (directionalLight.castShadow) copyShadow(this.directional.shadow, directionalLight.shadow)
    return this.scene
  }

  getViewerSize(renderer: { getSize(target: THREE.Vector2): THREE.Vector2 }): THREE.Vector2 {
    return renderer.getSize(this.viewerSize)
  }

  dispose() {
    this.directional.dispose()
    this.ambient.dispose()
    if (this.content?.parent === this.scene) this.scene.remove(this.content)
    this.content = undefined
  }
}

function copyLight(target: THREE.Light, source: THREE.Light) {
  target.color.copy(source.color)
  target.intensity = source.intensity
  target.visible = source.visible
  target.layers.mask = source.layers.mask
  target.position.copy(source.position)
  target.quaternion.copy(source.quaternion)
  target.scale.copy(source.scale)
}

function copyShadow(target: THREE.DirectionalLightShadow, source: THREE.DirectionalLightShadow) {
  if (!target.mapSize.equals(source.mapSize)) {
    target.map?.dispose()
    target.map = null
    target.mapSize.copy(source.mapSize)
  }
  target.bias = source.bias
  target.normalBias = source.normalBias
  target.radius = source.radius
  target.blurSamples = source.blurSamples
  target.intensity = source.intensity
  const camera = target.camera
  const from = source.camera
  if (
    camera.left !== from.left ||
    camera.right !== from.right ||
    camera.top !== from.top ||
    camera.bottom !== from.bottom ||
    camera.near !== from.near ||
    camera.far !== from.far
  ) {
    camera.left = from.left
    camera.right = from.right
    camera.top = from.top
    camera.bottom = from.bottom
    camera.near = from.near
    camera.far = from.far
    camera.updateProjectionMatrix()
  }
}
