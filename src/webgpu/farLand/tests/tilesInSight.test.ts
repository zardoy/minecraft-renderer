import * as THREE from 'three/webgpu'
import { describe, expect, it } from 'vitest'
import { setFrustumPlanes } from '../../cullCompute'
import { TILE_RECORD } from '../farLandTiles'
import { tilesInSight, type LandView } from '../tilesInSight'

/** 16 x 16 chunks around chunk `middle`, tops at 80, walls down to 60. */
function tilesAround(middle: number) {
  const records = new Int32Array(256 * TILE_RECORD)
  for (let i = 0; i < 256; i++) records.set([middle - 8 + (i % 16), middle - 8 + (i >> 4), 0, 80, 1, 0, 60, 0], i * TILE_RECORD)
  return records
}

function look(yaw: number, pitch: number, { chunk = 0, y = 70, fogFar = Infinity } = {}): LandView {
  const camera = new THREE.PerspectiveCamera(70, 2, 0.1, 1000)
  camera.rotation.set(pitch, yaw, 0, 'YXZ')
  camera.updateMatrixWorld()
  camera.updateProjectionMatrix()
  const planes = new THREE.StorageBufferAttribute(new Float32Array(24), 4)
  setFrustumPlanes(planes, new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), camera.coordinateSystem, false)
  return { planes: planes.array, section: { x: chunk, y: Math.floor(y / 16), z: chunk }, inSection: { x: 8, y: y % 16, z: 8 }, worldMinY: 0, fogFar }
}

function seenChunks(view: LandView, middle = 0) {
  const seen = new Int32Array(256 * TILE_RECORD)
  const count = tilesInSight(tilesAround(middle), 256, seen, view, true)
  return Array.from({ length: count }, (_, i) => [seen[i * TILE_RECORD]! - middle, seen[i * TILE_RECORD + 1]! - middle] as const)
}

describe('tiles of far land in sight', () => {
  it('are those in front of the camera, and the one it is in', () => {
    const north = seenChunks(look(0, 0))
    expect(north.length).toBeLessThan(150)
    expect(north).toContainEqual([0, 0])
    expect(north).toContainEqual([0, -8])
    expect(north.every(([, z]) => z <= 0)).toBe(true)
    const south = seenChunks(look(Math.PI, 0))
    expect(south).toContainEqual([0, 7])
    expect(south.every(([, z]) => z >= 0)).toBe(true)
  })

  it('are none in the sky', () => {
    expect(seenChunks(look(0, 1.4, { y: 90 }))).toEqual([])
    // but land above the eye is
    expect(seenChunks(look(0, 1.2, { y: 20 }))).toContainEqual([0, 0])
  })

  it('are the same far away from 0 0', () => {
    const chunk = 1_800_000
    expect(seenChunks(look(0.7, -0.2, { chunk }), chunk)).toEqual(seenChunks(look(0.7, -0.2)))
  })

  it('end where there is only fog', () => {
    const near = seenChunks(look(0, 0, { fogFar: 40 }))
    expect(near).toContainEqual([0, -3])
    expect(near).not.toContainEqual([0, -4])
  })

  it('keeps the whole record', () => {
    const seen = new Int32Array(256 * TILE_RECORD)
    const records = tilesAround(0)
    tilesInSight(records, 256, seen, { ...look(0, 0), planes: new Float32Array(24) }, true)
    expect(seen).toEqual(records)
  })

  it('are either those with cells of one block, or all others', () => {
    const records = tilesAround(0)
    for (let i = 0; i < 100; i++) records[i * TILE_RECORD + 2] = 1 + (i % 2)
    const everywhere = { ...look(0, 0), planes: new Float32Array(24) }
    const [fine, coarse] = [true, false].map(ofOneBlock => {
      const seen = new Int32Array(256 * TILE_RECORD)
      return { count: tilesInSight(records, 256, seen, everywhere, ofOneBlock), level: seen[2]! }
    })
    expect([fine, coarse]).toEqual([
      { count: 156, level: 0 },
      { count: 100, level: 1 }
    ])
  })
})
