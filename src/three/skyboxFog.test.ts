import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../lib/DebugGui', () => ({
  DebugGui: class {
    activate() {}
  }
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
})
