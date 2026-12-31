import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../lib/DebugGui', () => ({
  DebugGui: class {
    activate() {}
  }
}))

vi.mock('./threeJsUtils', () => ({
  loadThreeJsTextureFromUrlSync: () => ({ texture: new THREE.Texture({ width: 4, height: 2 } as any), promise: Promise.resolve() })
}))

const { SkyboxRenderer } = await import('./skyboxRenderer')

describe('SkyboxRenderer fog', () => {
  it('keeps one fog and background object while their values change', () => {
    const scene = new THREE.Scene()
    const sky = new SkyboxRenderer(scene, true, null)
    sky.updateTime(6000)
    const { fog, background } = scene
    expect(fog).toBeInstanceOf(THREE.Fog)
    const colorAtNoon = (fog as THREE.Fog).color.getHex()

    sky.updateTime(18_000)
    sky.update(new THREE.Vector3(0, 64, 0), 8)
    // three.js compares the fog by identity: a new object makes every material with fog look up its program again
    expect(scene.fog).toBe(fog)
    expect(scene.background).toBe(background)
    expect((scene.fog as THREE.Fog).color.getHex()).not.toBe(colorAtNoon)
    expect((scene.background as THREE.Color).getHex()).toBe((scene.fog as THREE.Fog).color.getHex())

    sky.updateWaterState(true, false)
    expect(scene.fog).toBe(fog)
    expect((scene.fog as THREE.Fog).near).toBe(0)
  })

  it('has nothing below the horizon but the background, which has the colour of the fog', () => {
    const scene = new THREE.Scene()
    const sky = new SkyboxRenderer(scene, true, null)
    sky.updateTime(6000)
    sky.update(new THREE.Vector3(0, 0, 0), 8)
    const heights = scene.children.map(mesh => new THREE.Box3().setFromObject(mesh).min.y)
    expect(heights).toHaveLength(1)
    // the camera is at 0
    expect(heights[0]).toBeGreaterThan(0)
    expect((scene.background as THREE.Color).getHex()).toBe((scene.fog as THREE.Fog).color.getHex())
  })

  it('shows a skybox image as it is, with the terrain fading into its horizon, and the water fog in its place under water', async () => {
    const getContext = () => ({ drawImage() {}, getImageData: () => ({ data: [255, 0, 51, 255] }) })
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = getContext
      }
    )
    const scene = new THREE.Scene()
    const sky = new SkyboxRenderer(scene, true, null)
    await sky.setSkyboxImage('image.png')
    vi.unstubAllGlobals()

    const meshes = scene.children as Array<THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>>
    const image = meshes.find(mesh => mesh.material.map)!
    const planes = meshes.filter(mesh => !mesh.material.map)
    expect(image.material.fog).toBe(false)
    sky.updateTime(18_000)
    expect([image.visible, ...planes.map(plane => plane.visible)]).toEqual([true, false])
    expect((scene.fog as THREE.Fog).color.toArray()).toEqual([1, 0, 0.2])
    // sideways distance only in the air, every direction under water: see fogDistance.ts
    expect((scene.fog as THREE.Fog).near).toBeGreaterThan(0)

    sky.updateWaterState(true, false)
    expect([image.visible, ...planes.map(plane => plane.visible)]).toEqual([false, true])
    expect((scene.fog as THREE.Fog).near).toBe(0)
  })
})
