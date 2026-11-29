import * as THREE from 'three'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { acquireSharedItemGeometry, clearUnusedItemGeometries, createItemMesh, sharedItemGeometryCount } from './itemMesh'

class FakeOffscreenCanvas {
  constructor(
    public width: number,
    public height: number
  ) {}

  getContext() {
    const { width, height } = this
    return {
      imageSmoothingEnabled: true,
      drawImage() {},
      // fully opaque: every pixel becomes part of the item
      getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) })
    }
  }
}

const sourceTexture = (width = 64, height = 64) => new THREE.Texture({ width, height } as unknown as ImageBitmap)
const region = { u: 0, v: 0, sizeX: 0.25, sizeY: 0.25 }

describe('shared 3D item geometry', () => {
  beforeAll(() => {
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  })
  afterAll(() => {
    clearUnusedItemGeometries()
    vi.unstubAllGlobals()
  })

  it('builds the geometry once per texture region and shares it', () => {
    clearUnusedItemGeometries()
    const texture = sourceTexture()
    const a = createItemMesh(texture, region)
    const b = createItemMesh(texture, region)
    expect(sharedItemGeometryCount()).toBe(1)
    expect((a.mesh as THREE.Mesh).geometry).toBe((b.mesh as THREE.Mesh).geometry)
    // each mesh keeps its own material: entity lighting tints material.color per entity
    expect((a.mesh as THREE.Mesh).material).not.toBe((b.mesh as THREE.Mesh).material)

    const other = createItemMesh(texture, { ...region, u: 0.25 })
    expect(sharedItemGeometryCount()).toBe(2)
    for (const result of [a, b, other]) result.cleanup?.()
  })

  it('keeps released geometry for reuse until it is cleared', () => {
    clearUnusedItemGeometries()
    const texture = sourceTexture()
    const first = acquireSharedItemGeometry(texture, region, 0.04)
    const dispose = vi.fn()
    first.geometry.addEventListener('dispose', dispose)
    first.release()
    first.release() // a second release of the same handle is ignored
    expect(sharedItemGeometryCount()).toBe(1)

    const again = acquireSharedItemGeometry(texture, region, 0.04)
    expect(again.geometry).toBe(first.geometry)
    clearUnusedItemGeometries()
    // still in use: not disposed
    expect(dispose).not.toHaveBeenCalled()
    again.release()
    clearUnusedItemGeometries()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(sharedItemGeometryCount()).toBe(0)
  })

  it('uses a new geometry when the texture image changes', () => {
    clearUnusedItemGeometries()
    const texture = sourceTexture()
    const before = acquireSharedItemGeometry(texture, region, 0.04)
    texture.image = { width: 64, height: 64 } as unknown as ImageBitmap
    const after = acquireSharedItemGeometry(texture, region, 0.04)
    expect(after.geometry).not.toBe(before.geometry)
    before.release()
    after.release()
  })
})
