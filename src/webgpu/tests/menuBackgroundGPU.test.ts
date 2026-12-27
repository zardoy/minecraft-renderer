import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three/webgpu'

import { drawPointsAsSprites } from '../pointSprites'

const loads: Array<{ url: string; finish: () => void }> = []
vi.mock('../../lib/utils', async original => ({
  ...(await original<object>()),
  loadImageFromUrl: (url: string) =>
    new Promise(resolve => {
      loads.push({ url, finish: () => resolve({ width: 1, height: 1 }) })
    })
}))
vi.mock('../../three/threeJsUtils', async original => ({
  ...(await original<object>()),
  loadThreeJsTextureFromBitmap: () => new THREE.Texture()
}))
vi.mock('../../three/entity/EntityMesh', () => ({
  EntityMesh: class {
    mesh = new THREE.Group().add(new THREE.Mesh())
  }
}))

const { ClassicMenuBackground } = await import('../../three/menuBackground/classic')

const cloud = () => {
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, 0, -180, 1, 0, -180, 0, 0, -180]), 3))
  geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(1), 3))
  return new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.9, vertexColors: true, transparent: true, opacity: 0.5 }))
}

describe('drawPointsAsSprites', () => {
  it('draws one sprite per point instead of the points', () => {
    const points = cloud()
    const sprite = drawPointsAsSprites(points)
    expect(sprite.parent).toBe(points)
    expect(sprite.count).toBe(3)
    expect((points.material as THREE.PointsMaterial).visible).toBe(false)
    expect(points.visible).toBe(true)
  })

  it('steps position and colour per sprite, otherwise every sprite gets the first four points', () => {
    const points = cloud()
    drawPointsAsSprites(points)
    const { position, color } = points.geometry.attributes as any
    expect(position.isInstancedBufferAttribute).toBe(true)
    expect(color.isInstancedBufferAttribute).toBe(true)
  })

  it('is sorted by the middle of the cloud, as points are', () => {
    expect(drawPointsAsSprites(cloud()).position.z).toBeCloseTo(-180)
  })
})

describe('ClassicMenuBackground', () => {
  it('puts every face on its side and uploads it, whatever order the images arrive in', async () => {
    const menu = new ClassicMenuBackground({ canvas: { width: 1, height: 1 }, renderer: { setClearColor() {} } })
    await menu.init()
    expect(loads).toHaveLength(6)
    let box!: THREE.Mesh
    menu.scene.traverse(object => {
      if (Array.isArray((object as THREE.Mesh).material)) box = object as THREE.Mesh
    })
    const materials = box.material as unknown as THREE.MeshBasicMaterial[]
    expect(materials).toHaveLength(6)
    expect(materials.some(m => m.visible)).toBe(false)

    loads[4].finish()
    await vi.waitFor(() => expect(materials[4].map).toBeTruthy())
    expect(materials.map(m => m.visible)).toEqual([false, false, false, false, true, false])
    expect(materials[4].map!.version).toBeGreaterThan(0)
  })
})
