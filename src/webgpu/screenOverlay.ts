/**
 * The hand and the waypoints: what is drawn over the finished world. They get a picture of their own before the world, and the world's
 * pass puts it on top as its last object.
 *
 * Drawn straight to the screen after the world they are passes of their own, and Safari does not wait for those: while chunks load and the
 * GPU is behind, it shows single frames without the hand. With one pass a frame is either there as a whole or not yet.
 */

import * as THREE from 'three/webgpu'
import { positionGeometry, screenUV, texture, vec4 } from 'three/tsl'
import type { HandRenderer } from '../three/holdingBlockTypes'

/** After everything else in the scene. */
const RENDER_ORDER = 1_000_000

export class ScreenOverlay {
  /** In the scene of the world. */
  readonly mesh: THREE.Mesh
  private readonly target = new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, generateMipmaps: false })
  private readonly size = new THREE.Vector2()
  private readonly clearColor = new THREE.Color()
  private isEmpty = true
  /** The renderer for what is drawn here: the first pass clears the picture as it begins, a clear of its own would be one more pass. */
  private readonly host: HandRenderer

  constructor(private readonly renderer: THREE.WebGPURenderer) {
    const { target } = this
    target.texture.name = 'hand and waypoints'
    const material = new THREE.NodeMaterial()
    material.name = 'screen overlay'
    material.fog = false
    material.depthTest = false
    material.depthWrite = false
    material.transparent = true
    // drawn onto nothing its colours are multiplied by their opacity already
    material.blending = THREE.CustomBlending
    material.blendSrc = THREE.OneFactor
    material.blendDst = THREE.OneMinusSrcAlphaFactor
    material.vertexNode = vec4(positionGeometry.xy, 0, 1)
    material.fragmentNode = texture(target.texture, screenUV)
    const triangle = new THREE.BufferGeometry()
    triangle.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
    this.mesh = new THREE.Mesh(triangle, material)
    this.mesh.name = 'screen overlay'
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = RENDER_ORDER
    this.mesh.visible = false

    const beginPass = () => {
      renderer.autoClear = this.isEmpty
      this.isEmpty = false
    }
    this.host = {
      autoClear: false,
      clearDepth: () => {
        if (!this.isEmpty) renderer.clearDepth()
      },
      setViewport: (x, y, width, height) => renderer.setViewport(x, y, width, height),
      render: (scene, camera) => {
        beginPass()
        renderer.render(scene, camera)
      },
      getSize: out => renderer.getSize(out)
    }
  }

  /** Before the world. `draw` gets the renderer to use; when it draws nothing, nothing is put over the world. */
  update(draw: (renderer: HandRenderer) => void): void {
    const { renderer, target, mesh } = this
    const { x: width, y: height } = renderer.getDrawingBufferSize(this.size)
    this.isEmpty = true
    if (width > 0 && height > 0) {
      target.setSize(width, height)
      const previousTarget = renderer.getRenderTarget()
      const { autoClear } = renderer
      const alpha = renderer.getClearAlpha()
      renderer.getClearColor(this.clearColor as any)
      renderer.setRenderTarget(target)
      renderer.setClearColor(0, 0)
      draw(this.host)
      renderer.setClearColor(this.clearColor, alpha)
      renderer.autoClear = autoClear
      renderer.setRenderTarget(previousTarget)
    }
    mesh.visible = !this.isEmpty
  }

  /** For frames that go elsewhere first (post effects) or have no overlay (a headset). */
  hide(): void {
    this.mesh.visible = false
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    ;(this.mesh.material as THREE.Material).dispose()
    this.target.dispose()
  }
}
