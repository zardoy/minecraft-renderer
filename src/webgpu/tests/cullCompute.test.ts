import { describe, expect, it } from 'vitest'
import * as THREE from 'three/webgpu'
import {
  createBucketStarts,
  createChunkIndex,
  createCullFinalize,
  createCullUniforms,
  createDistanceBuckets,
  createSectionCull,
  createVisibleList,
  DRAW_CHUNK_INDICES,
  DRAW_CHUNK_QUADS
} from '../cullCompute'
import { SECTION_META_STRIDE } from '../globalBlockBufferGPU'

describe('createChunkIndex', () => {
  it('is 32-bit, so three.js uploads it unchanged (it rewrites 0xFFFF in 16-bit indices to the primitive-restart value)', () => {
    const index = createChunkIndex()
    expect(index.array).toBeInstanceOf(Uint32Array)
    expect(index.count).toBe(DRAW_CHUNK_INDICES)
    let max = 0
    for (const value of index.array) max = Math.max(max, value)
    // the last corner of the chunk is a real vertex, not a restart index
    expect(max).toBe(DRAW_CHUNK_QUADS * 4 - 1)
  })

  it('draws every quad as [0,1,2, 2,1,3] over its own 4 corners, the last one included', () => {
    const indices = createChunkIndex().array
    for (const q of [0, 1, DRAW_CHUNK_QUADS - 1]) {
      expect(Array.from(indices.subarray(q * 6, q * 6 + 6))).toEqual([0, 1, 2, 2, 1, 3].map(c => q * 4 + c))
    }
  })
})

describe('compute nodes', () => {
  it('take their dispatch size from the caller (three >= 188 throws for nodes built with a count)', () => {
    const storage = (n: number, itemSize = 1) => new THREE.StorageBufferAttribute(new Float32Array(n * itemSize), itemSize)
    const resources = {
      sectionMeta: new THREE.StorageBufferAttribute(new Int32Array(SECTION_META_STRIDE), SECTION_META_STRIDE),
      visible: createVisibleList(16),
      args: new THREE.IndirectStorageBufferAttribute(new Uint32Array(8), 1),
      frustumPlanes: storage(6, 4),
      occlusion: new THREE.StorageBufferAttribute(new Uint32Array(4), 1)
    }
    const buckets = createDistanceBuckets()
    const nodes = [
      createSectionCull(resources, createCullUniforms()),
      createSectionCull(resources, createCullUniforms(), { buckets, phase: 'count' }),
      createBucketStarts(buckets),
      createSectionCull(resources, createCullUniforms(), { buckets, phase: 'write' }),
      createCullFinalize(resources)
    ]
    for (const node of nodes as any[]) {
      expect(node.isComputeNode).toBe(true)
      expect(node.count).toBeNull()
      expect(node.dispatchSize).toBeNull()
    }
  })
})

describe('order of see-through sections', () => {
  it('along any line of sight the grid distance grows with every section border, so far-to-near by it is exact', () => {
    let seed = 1
    const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647
    for (let n = 0; n < 300; n++) {
      const eye = [random() * 16, random() * 16, random() * 16]
      const direction = [random() - 0.5, random() - 0.5, random() - 0.5]
      let section = '0,0,0'
      let distance = 0
      for (let t = 0; t < 200; t += 0.05) {
        const at = eye.map((e, i) => Math.floor((e + direction[i]! * t) / 16))
        if (at.join() === section) continue
        const next = at.reduce((sum, v) => sum + Math.abs(v), 0)
        expect(next).toBeGreaterThan(distance)
        section = at.join()
        distance = next
      }
    }
  })
})
