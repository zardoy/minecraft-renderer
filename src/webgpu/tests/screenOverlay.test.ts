import * as THREE from 'three/webgpu'
import { describe, expect, it } from 'vitest'
import type { HandRenderer } from '../../three/holdingBlockTypes'
import { ScreenOverlay } from '../screenOverlay'

/** Writes down what is drawn, and where. */
function fakeRenderer() {
  const passes: string[] = []
  let target: THREE.RenderTarget | null = null
  let clearAlpha = 1
  const place = () => (target ? 'overlay' : 'screen')
  const renderer = {
    autoClear: true,
    getSize: (out: THREE.Vector2) => out.set(100, 50),
    getDrawingBufferSize: (out: THREE.Vector2) => out.set(200, 100),
    getRenderTarget: () => target,
    setRenderTarget: (next: THREE.RenderTarget | null) => void (target = next),
    getClearColor: (out: THREE.Color) => out.set(0x12_34_56),
    getClearAlpha: () => clearAlpha,
    setClearColor: (_: unknown, alpha = 1) => void (clearAlpha = alpha),
    setViewport() {},
    clearDepth: () => void passes.push(`${place()}: clear depth`),
    render(scene: THREE.Object3D) {
      passes.push(`${place()}: ${scene.name}${this.autoClear ? ', cleared' : ''} ${clearAlpha}`)
    }
  }
  return { renderer, passes, overlay: new ScreenOverlay(renderer as unknown as THREE.WebGPURenderer) }
}
const camera = new THREE.PerspectiveCamera()
const hand =
  (name: string) =>
  (renderer: HandRenderer): void => {
    renderer.autoClear = false
    renderer.clearDepth()
    const scene = new THREE.Scene()
    scene.name = name
    renderer.render(scene, camera)
  }

describe('what is drawn over the world', () => {
  it('never gets a pass of its own to the screen', () => {
    const { overlay, passes, renderer } = fakeRenderer()
    overlay.update(to => {
      hand('right')(to)
      hand('left')(to)
    })
    // one pass clears and draws, a second hand is in front of the first
    expect(passes).toEqual(['overlay: right, cleared 0', 'overlay: clear depth', 'overlay: left 0'])
    expect(overlay.mesh.visible).toBe(true)
    // as it was for the world
    expect([renderer.getRenderTarget(), renderer.getClearAlpha(), renderer.autoClear]).toEqual([null, 1, true])
  })

  it('is not there when nothing was drawn, also not the picture of the frame before', () => {
    const { overlay } = fakeRenderer()
    overlay.update(hand('right'))
    overlay.update(() => {})
    expect(overlay.mesh.visible).toBe(false)
    overlay.update(hand('right'))
    overlay.hide()
    expect(overlay.mesh.visible).toBe(false)
  })
})
