import * as THREE from 'three'
import { expect, test, vi } from 'vitest'
import { BlockBreakParticlesModule } from '../modules/blockBreakParticles'
import { ParticleQuads } from '../modules/particleQuads'
import { SceneOrigin } from '../sceneOrigin'

const setup = () => {
  const scene = new THREE.Scene()
  const sceneOrigin = new SceneOrigin(scene)
  const eye = new THREE.Vector3(100_000.5, 71.6, -200_000.5)
  sceneOrigin.update(eye.x, eye.y, eye.z)
  const module = new BlockBreakParticlesModule({
    scene,
    sceneOrigin,
    getCameraPosition: () => eye,
    camera: new THREE.PerspectiveCamera(),
    material: { map: new THREE.Texture() },
    itemsTexture: new THREE.Texture(),
    resourcesManager: {
      currentResources: {
        blocksAtlasJson: {
          suSv: 0.25,
          textures: Object.fromEntries(['stone', 'oak_leaves', 'spruce_leaves', 'cherry_leaves'].map(name => [name, { u: 0.5, v: 0.25 }]))
        },
        itemsAtlasJson: { suSv: 0.25, textures: { bread: { u: 0, v: 0 } } }
      }
    }
  } as any)
  module.enable()
  // one frame without particles: both batches are drawn once to compile them
  module.render(0)
  for (const mesh of scene.children) (mesh.onAfterRender as any)()
  return { module, scene, sceneOrigin, eye }
}

const floor = new Array<number>(25).fill(60)
const visibleMeshes = (scene: THREE.Scene) => scene.children.filter(c => c.visible) as THREE.Mesh[]

test('both batches are drawn once before the first particle, then hidden', () => {
  const { module, scene } = setup()
  expect(visibleMeshes(scene)).toHaveLength(2)
  module.render(0)
  expect(visibleMeshes(scene)).toHaveLength(0)
})

test('all particles of an atlas are one mesh, gone when the last one expires', () => {
  const { module, scene } = setup()
  module.spawnBlockBreakParticles(100_002, 70, -200_000, 'stone', floor)
  module.spawnBlockBreakParticles(100_003, 70, -200_000, 'stone', floor)
  module.render(0.01)
  expect(visibleMeshes(scene)).toHaveLength(1)
  expect(visibleMeshes(scene)[0]!.geometry.drawRange.count).toBe(2 * 64 * 6)

  module.spawnItemParticles(100_000, 71, -200_000, 'bread', 5, floor)
  module.render(0.01)
  expect(visibleMeshes(scene)).toHaveLength(2)

  // vanilla lifetime: at most 40 ticks
  for (let i = 0; i < 45; i++) module.render(0.05)
  expect(visibleMeshes(scene)).toHaveLength(0)
})

test('particles stay at their world position when the camera moves after the update', () => {
  const { module, scene, sceneOrigin, eye } = setup()
  module.spawnBlockBreakParticles(100_002, 70, -200_000, 'stone', floor)
  module.render(0)
  const mesh = visibleMeshes(scene)[0]!
  const corner = () => {
    const p = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).array
    return p[0]! + mesh.position.x + sceneOrigin.x
  }
  const before = corner()
  expect(before).toBeGreaterThan(100_001.5)
  expect(before).toBeLessThan(100_003.5)
  sceneOrigin.update(eye.x + 3, eye.y, eye.z)
  expect(corner()).toBeCloseTo(before, 3)
})

test('squares face the eye like a mesh turned with lookAt', () => {
  const quads = new ParticleQuads(new THREE.MeshBasicMaterial(), 4)
  const at = new THREE.Vector3(1, -2, 3)
  const eye = new THREE.Vector3(0.3, 0.6, 0.5)
  quads.begin(eye.x, eye.y, eye.z)
  quads.add(at.x, at.y, at.z, 0.2, 0, 0, 1, 1, [1, 1, 1])
  quads.end()

  const plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1))
  plane.position.copy(at)
  plane.scale.setScalar(0.2)
  plane.lookAt(eye)
  plane.updateMatrixWorld()
  for (let i = 0; i < 4; i++) {
    const expected = new THREE.Vector3().fromBufferAttribute(plane.geometry.getAttribute('position'), i).applyMatrix4(plane.matrixWorld)
    const actual = new THREE.Vector3().fromBufferAttribute(quads.mesh.geometry.getAttribute('position'), i)
    expect(actual.distanceTo(expected)).toBeLessThan(1e-5)
  }
})

test('leaves have the colour of the block, also when the game data has no tints for them', () => {
  vi.stubGlobal('loadedData', { tints: { foliage: { data: [] }, constant: { data: [] } } })
  const colorOf = (blockName: string, biomeName?: string) => {
    const { module, scene } = setup()
    module.spawnBlockBreakParticles(100_002, 70, -200_000, blockName, floor, biomeName)
    module.render(0)
    const color = visibleMeshes(scene)[0]!.geometry.getAttribute('color')
    // particles are the block's colour at 60 %
    return [color.getX(0), color.getY(0), color.getZ(0)].map(v => Math.round((v / 0.6) * 255))
  }
  expect(colorOf('stone')).toEqual([255, 255, 255])
  expect(colorOf('spruce_leaves')).toEqual([0x61, 0x99, 0x61])
  expect(colorOf('oak_leaves', 'swamp')).toEqual([0x6a, 0x70, 0x39])
  expect(colorOf('oak_leaves', 'a_biome_of_a_newer_version')).toEqual([0x59, 0xae, 0x30])
  expect(colorOf('cherry_leaves')).toEqual([255, 255, 255])
  vi.unstubAllGlobals()
})
