import { test, expect, vi } from 'vitest'
import * as THREE from 'three'

vi.mock('../entity/EntityMesh', () => ({
  getMesh: vi.fn()
}))

const bannerMocks = vi.hoisted(() => ({
  created: 0,
  released: [] as unknown[]
}))
vi.mock('../bannerRenderer', async () => {
  const THREE = await import('three')
  const texture = new THREE.Texture()
  return {
    getBannerTexture: () => texture,
    releaseBannerTexture: (t: unknown) => bannerMocks.released.push(t),
    createBannerMesh: (position: { x: number; y: number; z: number }) => {
      bannerMocks.created++
      const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true })
      const group = new THREE.Group() as THREE.Group & { bannerMaterial?: THREE.MeshBasicMaterial; bannerTexture?: THREE.Texture }
      group.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material))
      group.bannerMaterial = material
      group.bannerTexture = texture
      group.position.set(position.x, position.y, position.z)
      return group
    }
  }
})

import { ChunkMeshManager } from '../chunkMeshManager'
import type { WorldRendererThree } from '../worldRendererThree'
import { BlockEffects } from '../blockEffects'
import type { MesherGeometryOutput } from '../../mesher-shared/shared'

function makeQuadArrays() {
  const positions = new Float32Array([-1, -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1])
  const colors = new Float32Array(12).fill(1)
  const skyLights = new Float32Array(4).fill(1)
  const blockLights = new Float32Array(4).fill(0)
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3])
  return { positions, colors, skyLights, blockLights, uvs, indices }
}

function makeBlendOnlyGeometry(): MesherGeometryOutput {
  const blend = makeQuadArrays()
  return {
    sectionYNumber: 0,
    chunkKey: '0,0',
    sectionStartY: 0,
    sectionEndY: 16,
    sectionStartX: 0,
    sectionEndX: 16,
    sectionStartZ: 0,
    sectionEndZ: 16,
    sx: 8,
    sy: 8,
    sz: 8,
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    colors: new Float32Array(0),
    skyLights: new Float32Array(0),
    blockLights: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
    indicesCount: 0,
    using32Array: true,
    tiles: {},
    heads: {},
    signs: {},
    banners: {},
    hadErrors: false,
    blocksCount: 1,
    blend: {
      positions: blend.positions,
      normals: new Float32Array(12),
      colors: blend.colors,
      skyLights: blend.skyLights,
      blockLights: blend.blockLights,
      uvs: blend.uvs,
      indices: blend.indices
    }
  }
}

function createManager(blockEntities: Record<string, unknown>) {
  const scene = new THREE.Scene()
  const worldRenderer = {
    shaderCubeBlocksEnabled: () => false,
    getModule: () => undefined,
    sceneOrigin: { track: () => {}, removeAndUntrack: () => {}, removeAndUntrackAll: () => {} },
    blockEntities,
    blockEffects: new BlockEffects(),
    worldRendererConfig: {},
    viewDistance: 9,
    loadedChunks: {},
    displayOptions: { inWorldRenderingConfig: {} },
    finishedChunks: {}
  } as unknown as WorldRendererThree
  return new ChunkMeshManager(worldRenderer, scene, new THREE.MeshBasicMaterial(), 256, 1)
}

const withBanners = (banners: MesherGeometryOutput['banners']): MesherGeometryOutput => ({ ...makeBlendOnlyGeometry(), banners })
const bannerObjects = (manager: ChunkMeshManager, key: string) => [...(manager.sectionObjects[key]?.bannersContainer?.children ?? [])]

test('ChunkMeshManager: a re-mesh keeps unchanged banners and rebuilds changed ones', () => {
  const entity = { Patterns: [] }
  const blockEntities: Record<string, unknown> = { '1,2,3': entity, '4,2,3': { Patterns: [] } }
  const manager = createManager(blockEntities)
  const key = '0,0,0'
  const meta = { isWall: false, rotation: 0, blockName: 'white_banner', blockLightNorm: 0, skyLightNorm: 1 }
  manager.updateSection(key, withBanners({ '1,2,3': meta, '4,2,3': meta }))
  expect(bannerMocks.created).toBe(2)
  const [first, second] = bannerObjects(manager, key)

  // same block entities, same light: both kept, no texture released
  manager.updateSection(key, withBanners({ '1,2,3': meta, '4,2,3': meta }))
  expect(bannerMocks.created).toBe(2)
  expect(bannerObjects(manager, key)).toEqual([first, second])
  expect(bannerMocks.released).toHaveLength(0)

  // light changed for one, the other block entity is gone: one rebuilt, one disposed (its texture released)
  manager.updateSection(key, withBanners({ '1,2,3': { ...meta, blockLightNorm: 0.5 } }))
  expect(bannerMocks.created).toBe(3)
  const now = bannerObjects(manager, key)
  expect(now).toHaveLength(1)
  expect(now[0]).not.toBe(first)
  expect(bannerMocks.released).toHaveLength(2)

  // the server replaced the block entity: rebuilt
  blockEntities['1,2,3'] = { Patterns: [{ Pattern: 'bs', Color: 1 }] }
  manager.updateSection(key, withBanners({ '1,2,3': { ...meta, blockLightNorm: 0.5 } }))
  expect(bannerMocks.created).toBe(4)
})
