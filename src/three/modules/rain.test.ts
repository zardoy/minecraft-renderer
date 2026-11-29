import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { RainModule } from './rain'

const makeWorld = (camera: THREE.Vector3, ground: number) => {
  const lookups: string[] = []
  const heightmap = new Int16Array(256).fill(ground)
  const heightmaps = new Proxy({} as Record<string, Int16Array>, {
    get(_t, key) {
      if (typeof key === 'string') lookups.push(key)
      return heightmap
    }
  })
  const worldRenderer = {
    scene: new THREE.Scene(),
    worldRendererConfig: { rainColor: 'rgb(118, 148, 226)', rainOpacity: 0.5, isRaining: true },
    onReactiveConfigUpdated: () => () => {},
    getCameraPosition: () => camera,
    reactiveState: { world: { heightmaps } }
  }
  return { worldRenderer, lookups }
}

describe('RainModule', () => {
  it('looks up each chunk heightmap at most once per frame, also far from 0,0', () => {
    const camera = new THREE.Vector3(-499_897, 70, 496_590)
    const { worldRenderer, lookups } = makeWorld(camera, 60)
    const rain = new RainModule(worldRenderer as never)
    rain.enable()
    for (let frame = 0; frame < 3; frame++) {
      lookups.length = 0
      rain.render!(1 / 30)
      // particles stay within RANGE (32 blocks) of the camera: a handful of chunks, each looked up once
      expect(lookups.length).toBeGreaterThan(0)
      expect(new Set(lookups).size).toBe(lookups.length)
      expect(lookups.length).toBeLessThanOrEqual(49)
    }
  })

  it('respawns particles that reached the ground', () => {
    const camera = new THREE.Vector3(8, 70, 8)
    // ground just below the camera: every particle falling below it respawns at the top
    const { worldRenderer } = makeWorld(camera, 69)
    const rain = new RainModule(worldRenderer as never)
    rain.enable()
    for (let frame = 0; frame < 60; frame++) rain.render!(1 / 20)
    const mesh = worldRenderer.scene.children.find(c => c.name === 'rain-particles') as THREE.InstancedMesh
    const matrix = new THREE.Matrix4()
    const position = new THREE.Vector3()
    for (let i = 0; i < 50; i++) {
      mesh.getMatrixAt(i, matrix)
      position.setFromMatrixPosition(matrix)
      // camera-relative: never far below the ground (70 - 69 = 1 block below the camera, plus the despawn offset)
      expect(position.y).toBeGreaterThan(-6)
    }
  })
})
