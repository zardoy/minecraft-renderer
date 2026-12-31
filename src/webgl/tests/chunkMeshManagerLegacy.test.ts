import { test, expect, vi } from 'vitest'
import * as THREE from 'three'

vi.mock('../../three/entity/EntityMesh', () => ({
  getMesh: vi.fn()
}))

import { ChunkMeshManager } from '../chunkMeshManager'
import type { WorldRendererThree } from '../worldRendererThree'
import { BlockEffects } from '../../three/blockEffects'
import type { MesherGeometryOutput } from '../../mesher-shared/shared'
import { CubeFaces } from '../../world-mesher/cubeFaces'
import { SHADER_CUBES_FORMAT_VERSION } from '../../mesher-shared/shaderCubeFormat'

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
    heads: {},
    signs: {},
    banners: {},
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

function makeMixedGeometry(): MesherGeometryOutput {
  const opaque = makeQuadArrays()
  const blend = makeQuadArrays()
  return {
    sx: 8,
    sy: 8,
    sz: 8,
    positions: opaque.positions,
    normals: new Float32Array(12),
    colors: opaque.colors,
    skyLights: opaque.skyLights,
    blockLights: opaque.blockLights,
    uvs: opaque.uvs,
    indices: opaque.indices,
    heads: {},
    signs: {},
    banners: {},
    blocksCount: 2,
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

function makeInvalidBlendGeometry(): MesherGeometryOutput {
  const geo = makeBlendOnlyGeometry()
  const blend = geo.blend!
  return {
    ...geo,
    blend: {
      ...blend,
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 1, 3])
    }
  }
}

type ManagerOptions = {
  shaderCubes?: boolean
  nearReveal?: boolean
  finishedChunks?: Record<string, boolean>
}

function makeShaderCubeOnlyGeometry(): MesherGeometryOutput {
  const cubes = new CubeFaces()
  cubes.begin(0, 0, 0)
  for (let side = 0; side < 6; side++) cubes.add(0, side, { index: 1, flipU: false, flipV: false }, 0, 0xff, 0x3c_3c_3c_3c, 0x3c_3c_3c_3c)
  return {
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
    heads: {},
    signs: {},
    banners: {},
    blocksCount: 1,
    shaderCubes: { words: cubes.take(), count: cubes.count, formatVersion: SHADER_CUBES_FORMAT_VERSION }
  }
}

function makeCullCamera(): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.set(8, 8, 20)
  camera.lookAt(8, 8, 8)
  camera.updateMatrixWorld()
  return camera
}

function drainCubeUploads(manager: ChunkMeshManager): void {
  const gb = manager.globalBlockBuffer
  if (!gb) return
  while (gb.hasPendingUploads()) gb.uploadDirtyRange()
}

test('ChunkMeshManager: a far column is shown only after the nearer loaded column finishes, however long that takes', () => {
  vi.useFakeTimers()
  try {
    const manager = createManager({ nearReveal: true, finishedChunks: { '32,0': true } })
    const world = (manager as unknown as { worldRenderer: { loadedChunks: Record<string, boolean>; finishedChunks: Record<string, boolean> } }).worldRenderer
    world.loadedChunks['16,0'] = true
    const section = new THREE.Object3D()
    section.visible = false
    manager.sectionObjects['32,0,0'] = section as (typeof manager.sectionObjects)[string]
    manager.waitingChunksToDisplay['32,0'] = ['32,0,0']

    manager.finishChunkDisplay('32,0')
    expect(manager.pendingNearReveal.has('32,0')).toBe(true)
    expect(section.visible).toBe(false)
    vi.advanceTimersByTime(60_000)
    expect(section.visible).toBe(false)

    world.finishedChunks['16,0'] = true
    manager.finishChunkDisplay('16,0')
    expect(manager.pendingNearReveal.has('32,0')).toBe(false)
    expect(section.visible).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})

test('ChunkMeshManager: a nearer column the renderer does not have does not hide a finished one', () => {
  const manager = createManager({ nearReveal: true, finishedChunks: { '32,0': true } })
  const section = new THREE.Object3D()
  section.visible = false
  manager.sectionObjects['32,0,0'] = section as (typeof manager.sectionObjects)[string]
  manager.waitingChunksToDisplay['32,0'] = ['32,0,0']
  manager.finishChunkDisplay('32,0')
  expect(section.visible).toBe(true)
})

function createManager(opts: ManagerOptions = {}): ChunkMeshManager {
  const scene = new THREE.Scene()
  const material = new THREE.MeshBasicMaterial()
  const worldRenderer = {
    shaderCubeBlocksEnabled: () => opts.shaderCubes ?? false,
    getModule: () => undefined,
    sceneOrigin: {
      track: () => {},
      removeAndUntrack: () => {},
      removeAndUntrackAll: () => {}
    },
    blockEntities: {},
    blockEffects: new BlockEffects(),
    worldRendererConfig: {},
    viewerChunkPosition: opts.nearReveal ? { x: 0, z: 0 } : undefined,
    viewDistance: 9,
    loadedChunks: opts.nearReveal ? { '32,0': true } : {},
    displayOptions: { inWorldRenderingConfig: {} },
    finishedChunks: opts.finishedChunks ?? (opts.shaderCubes ? { '0,0': true } : {})
  } as unknown as WorldRendererThree
  return new ChunkMeshManager(worldRenderer, scene, material, 256, 1)
}

test('ChunkMeshManager: blend section routes to global blend buffer', () => {
  const manager = createManager()
  const key = '0,0,0'
  const geo = makeBlendOnlyGeometry()

  manager.updateSection(key, geo)

  expect(manager.globalLegacyBlendBuffer?.hasSection(key)).toBe(true)
  expect(manager.sectionObjects[key]?.hasBlendMesh).toBe(false)
  expect(manager.sectionUsesPooledLegacyMesh(key)).toBe(false)

  manager.cleanupSection(key)
  manager.dispose()
})

test('ChunkMeshManager: cleanup removes blend from global buffer', () => {
  const manager = createManager()
  const key = '0,0,0'
  manager.updateSection(key, makeBlendOnlyGeometry())
  expect(manager.globalLegacyBlendBuffer?.hasSection(key)).toBe(true)

  manager.cleanupSection(key)
  expect(manager.globalLegacyBlendBuffer?.hasSection(key)).toBe(false)

  manager.dispose()
})

test('ChunkMeshManager: hidden section excluded from draw spans', () => {
  const manager = createManager()
  const key = '0,0,0'
  manager.updateSection(key, makeBlendOnlyGeometry())
  const section = manager.sectionObjects[key]!
  section.visible = false

  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000)
  camera.position.set(8, 8, 20)
  camera.lookAt(8, 8, 8)
  camera.updateMatrixWorld()

  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalLegacyBlendBuffer?.getVisibleIndexSpans().length).toBe(0)

  section.visible = true
  const blendBuf = manager.globalLegacyBlendBuffer!
  while (blendBuf.hasPendingUploads()) blendBuf.uploadDirtyRange()
  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalLegacyBlendBuffer?.getVisibleIndexSpans().length).toBeGreaterThan(0)

  manager.cleanupSection(key)
  manager.dispose()
})

test('ChunkMeshManager: invalid blend geometry falls back to pooled mesh', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const manager = createManager()
  const key = '0,0,0'

  manager.updateSection(key, makeInvalidBlendGeometry())

  expect(warn).toHaveBeenCalledWith(expect.stringContaining('blend invariant violation'))
  expect(manager.globalLegacyBlendBuffer?.hasSection(key)).toBe(false)
  expect(manager.sectionObjects[key]?.hasBlendMesh).toBe(true)
  expect(manager.sectionUsesPooledLegacyMesh(key)).toBe(true)

  warn.mockRestore()
  manager.cleanupSection(key)
  manager.dispose()
})

test('ChunkMeshManager: mixed opaque and blend route to separate global buffers', () => {
  const manager = createManager()
  const key = '0,0,0'

  manager.updateSection(key, makeMixedGeometry())

  expect(manager.globalLegacyBuffer?.hasSection(key)).toBe(true)
  expect(manager.globalLegacyBlendBuffer?.hasSection(key)).toBe(true)
  expect(manager.sectionObjects[key]?.hasBlendMesh).toBe(false)
  expect(manager.sectionUsesPooledLegacyMesh(key)).toBe(false)

  manager.cleanupSection(key)
  expect(manager.globalLegacyBuffer?.hasSection(key)).toBe(false)
  expect(manager.globalLegacyBlendBuffer?.hasSection(key)).toBe(false)

  manager.dispose()
})

test('ChunkMeshManager: hidden cube section excluded from draw spans', () => {
  const manager = createManager({ shaderCubes: true })
  const key = '0,0,0'
  manager.updateSection(key, makeShaderCubeOnlyGeometry())
  const section = manager.sectionObjects[key]!
  expect(manager.globalBlockBuffer?.hasSection(key)).toBe(true)
  drainCubeUploads(manager)

  const camera = makeCullCamera()
  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalBlockBuffer?.getVisibleSpans().length).toBeGreaterThan(0)

  section.visible = false
  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalBlockBuffer?.getVisibleSpans().length).toBe(0)

  section.visible = true
  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalBlockBuffer?.getVisibleSpans().length).toBeGreaterThan(0)

  manager.cleanupSection(key)
  manager.dispose()
})

test('ChunkMeshManager: finishChunkDisplay reveals cube spans and marks cull dirty', () => {
  const manager = createManager({ shaderCubes: true, finishedChunks: {} })
  const key = '0,0,0'
  manager.updateSection(key, makeShaderCubeOnlyGeometry())
  expect(manager.sectionObjects[key]?.visible).toBe(false)
  expect(manager.globalBlockBuffer?.hasSection(key)).toBe(true)

  const camera = makeCullCamera()
  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalBlockBuffer?.getVisibleSpans().length).toBe(0)

  const markCullDirtySpy = vi.spyOn(manager, 'markCullDirty')
  manager.finishChunkDisplay('0,0')
  expect(manager.sectionObjects[key]?.visible).toBe(true)
  expect(markCullDirtySpy).toHaveBeenCalled()

  drainCubeUploads(manager)
  manager.updateSectionCullAndSort(camera, 8, 8, 20, false)
  expect(manager.globalBlockBuffer?.getVisibleSpans().length).toBeGreaterThan(0)

  markCullDirtySpy.mockRestore()
  manager.cleanupSection(key)
  manager.dispose()
})
