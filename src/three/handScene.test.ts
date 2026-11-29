import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { HandScene } from './handScene'

const worldLights = () => {
  const ambient = new THREE.AmbientLight(0x33_44_55, 0.7)
  const directional = new THREE.DirectionalLight(0xff_ee_dd, 1.3)
  directional.position.set(10, 20, 30)
  directional.target.position.set(1, 2, 3)
  directional.target.updateMatrixWorld()
  return { ambient, directional }
}

describe('HandScene', () => {
  it('keeps one scene and copies the world lights every frame', () => {
    const hand = new HandScene()
    const { ambient, directional } = worldLights()
    const content = new THREE.Group()
    const scene = hand.prepare(content, ambient, directional)
    expect(hand.prepare(content, ambient, directional)).toBe(scene)
    expect(content.parent).toBe(scene)

    const lights = scene.children.filter(c => (c as THREE.Light).isLight) as THREE.Light[]
    expect(lights).toHaveLength(2)
    const handDirectional = lights.find(l => l instanceof THREE.DirectionalLight) as THREE.DirectionalLight
    expect(handDirectional.color.getHex()).toBe(0xff_ee_dd)
    expect(handDirectional.position.toArray()).toEqual([10, 20, 30])
    expect(new THREE.Vector3().setFromMatrixPosition(handDirectional.target.matrixWorld).toArray()).toEqual([1, 2, 3])

    directional.intensity = 0.2
    ambient.color.setHex(0x11_11_11)
    hand.prepare(content, ambient, directional)
    expect(handDirectional.intensity).toBe(0.2)
    expect((lights.find(l => l instanceof THREE.AmbientLight) as THREE.AmbientLight).color.getHex()).toBe(0x11_11_11)
    expect(scene.children.filter(c => (c as THREE.Light).isLight)).toHaveLength(2)
  })

  it('swaps the content when the hand group is replaced', () => {
    const hand = new HandScene()
    const { ambient, directional } = worldLights()
    const first = new THREE.Group()
    const second = new THREE.Group()
    const scene = hand.prepare(first, ambient, directional)
    hand.prepare(second, ambient, directional)
    expect(first.parent).toBe(null)
    expect(second.parent).toBe(scene)
  })

  it('reuses the shadow map until the world light changes its size', () => {
    const hand = new HandScene()
    const { ambient, directional } = worldLights()
    directional.castShadow = true
    const content = new THREE.Group()
    const scene = hand.prepare(content, ambient, directional)
    const handDirectional = scene.children.find(c => c instanceof THREE.DirectionalLight) as THREE.DirectionalLight
    const map = new THREE.WebGLRenderTarget(1, 1)
    handDirectional.shadow.map = map
    hand.prepare(content, ambient, directional)
    expect(handDirectional.shadow.map).toBe(map)
    directional.shadow.mapSize.set(1024, 1024)
    hand.prepare(content, ambient, directional)
    expect(handDirectional.shadow.map).toBe(null)
    expect(handDirectional.shadow.mapSize.x).toBe(1024)
  })
})
