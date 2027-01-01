import * as THREE from 'three'
import { beforeEach, expect, test, vi } from 'vitest'
import { createEntityMaterial } from '../../entityMaterials'
import { BATCHED_LAYER, EntityBatch } from '../entityBatch'

let alpha = 255
vi.mock('../../../../lib/utils', () => ({
  createCanvas: () => ({
    getContext: () => ({
      drawImage() {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(alpha) })
    })
  })
}))

const scene = new THREE.Scene()
let batch: EntityBatch

beforeEach(() => {
  alpha = 255
  scene.clear()
  batch = new EntityBatch(() => scene)
})

const loaded = (width = 64, height = 64) => {
  const texture = new THREE.Texture({ width, height } as unknown as HTMLImageElement)
  texture.needsUpdate = true
  return texture
}

const addMob = (map: THREE.Texture | null = loaded(), material: THREE.MeshLambertMaterial = createEntityMaterial()) => {
  const root = new THREE.Group()
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material)
  material.map = map
  root.add(mesh)
  scene.add(root)
  batch.changed(root)
  return { root, mesh, material }
}

/** As the renderer does it: everything gets its matrix, then the skeleton is asked. */
const draw = () => {
  batch.update()
  scene.updateMatrixWorld()
  const drawn = scene.children.filter((child): child is THREE.SkinnedMesh => child.name === 'entity_parts' && child.visible)
  for (const { skeleton } of drawn) {
    if (!skeleton.boneTexture) skeleton.computeBoneTexture()
    skeleton.update()
  }
  return drawn
}

/** Where the triangles end up, without those of size 0. */
const boxOf = ({ geometry, skeleton }: THREE.SkinnedMesh) => {
  const box = new THREE.Box3()
  const { position, skinIndex } = geometry.attributes
  const corner = new THREE.Vector3()
  const matrix = new THREE.Matrix4()
  const index = geometry.index!.array
  for (let i = 0; i < geometry.drawRange.count; i += 3) {
    if (index[i] === index[i + 1]) continue
    for (let j = i; j < i + 3; j++) {
      matrix.fromArray(skeleton.boneMatrices!, skinIndex!.getX(index[j]!) * 16)
      if (matrix.elements[15] === 0) continue
      box.expandByPoint(corner.fromBufferAttribute(position as THREE.BufferAttribute, index[j]!).applyMatrix4(matrix))
    }
  }
  return box
}

const centerOf = (mesh: THREE.SkinnedMesh) => boxOf(mesh).getCenter(new THREE.Vector3()).toArray()

test('many mobs take one draw call, and are where their objects are', () => {
  const first = addMob()
  const second = addMob()
  second.root.position.set(10, 0, 0)
  const [all, ...others] = draw()
  expect(others).toEqual([])
  expect(first.mesh.layers.mask).toBe(2 ** 30)
  expect(BATCHED_LAYER).toBe(30)
  expect(centerOf(all!)).toEqual([5, 0, 0])

  second.root.visible = false
  draw()
  expect(centerOf(all!)).toEqual([0, 0, 0])
  second.root.visible = true
  second.mesh.visible = false
  draw()
  expect(centerOf(all!)).toEqual([0, 0, 0])
  second.mesh.visible = true
  draw()
  expect(centerOf(all!)).toEqual([5, 0, 0])

  batch.remove(first.root)
  draw()
  expect(first.mesh.layers.mask).toBe(1)
  expect(centerOf(all!)).toEqual([10, 0, 0])
  batch.remove(second.root)
  expect(draw()).toEqual([])
})

test('an entity out of the scene is not drawn', () => {
  const { root } = addMob()
  const [all] = draw()
  root.removeFromParent()
  draw()
  expect(boxOf(all!).isEmpty()).toBe(true)
})

test('all stay where they are when there have to be more', () => {
  const mobs = Array.from({ length: 300 }, (_, i) => {
    const mob = addMob()
    mob.root.position.set(i, 0, 0)
    mob.material.color.setRGB(i / 300, 0, 0)
    return mob
  })
  const [all] = draw()
  expect(boxOf(all!).min.x).toBe(-0.5)
  expect(boxOf(all!).max.x).toBe(299.5)
  const { color } = all!.geometry.attributes
  expect(color!.getX(0)).toBe(0)
  expect(color!.getX(299 * 24)).toBeCloseTo(299 / 300, 2)
  for (const { root } of mobs.slice(1)) batch.remove(root)
  for (let i = 0; i < 299; i++) addMob().root.position.set(0, i, 0)
  draw()
  expect(boxOf(all!).max.toArray()).toEqual([0.5, 298.5, 0.5])
})

test('shows colours and pictures that change', () => {
  const { mesh, material, root } = addMob(null)
  expect(draw()).toEqual([])
  material.map = loaded()
  const [all] = draw()
  const { color } = all!.geometry.attributes
  material.color.setRGB(0.2, 0.4, 0.6)
  draw()
  expect([color!.getX(5), color!.getY(5), color!.getZ(5)]).toEqual([0.2, 0.4, 0.6])

  // hit: it turns red with a material of its own
  const red = material.clone()
  red.color.setRGB(1, 0, 0)
  mesh.material = red
  batch.changed(root)
  expect(draw()).toEqual([all])
  expect([color!.getX(5), color!.getY(5)]).toEqual([1, 0])

  red.opacity = 0.5
  red.needsUpdate = true
  expect(draw()).toEqual([])
  expect(mesh.layers.mask).toBe(1)
})

test('bones that have vertices move them', () => {
  const root = new THREE.Group()
  const geometry = new THREE.BoxGeometry(1, 1, 1)
  geometry.setAttribute(
    'skinIndex',
    new THREE.Uint16BufferAttribute(
      new Uint16Array(24 * 4).map((_, i) => (i % 4 ? 0 : 1)),
      4
    )
  )
  geometry.setAttribute(
    'skinWeight',
    new THREE.Float32BufferAttribute(
      new Float32Array(24 * 4).map((_, i) => (i % 4 ? 0 : 1)),
      4
    )
  )
  const mesh = new THREE.SkinnedMesh(geometry, createEntityMaterial())
  mesh.material.map = loaded()
  const bones = [new THREE.Bone(), new THREE.Bone()]
  bones[1]!.position.set(0, 3, 0)
  mesh.add(...bones)
  mesh.bind(new THREE.Skeleton(bones))
  root.add(mesh)
  root.position.set(0, 0, 7)
  scene.add(root)
  batch.changed(root)
  const [all] = draw()
  expect(centerOf(all!)).toEqual([0, 0, 7])
  bones[1]!.position.set(2, 3, 0)
  draw()
  expect(centerOf(all!)).toEqual([2, 0, 7])
})

test('draws themselves: half transparent, big pictures, name tags, boats, animated models', () => {
  const big = addMob(loaded(1024, 1024))
  const tag = addMob()
  tag.mesh.name = 'nametag'
  const boat = addMob()
  boat.mesh.renderOrder = 2
  const animated = addMob()
  animated.mesh.onBeforeRender = () => {}
  expect(draw()).toEqual([])
  alpha = 128
  const slime = addMob()
  expect(draw()).toEqual([])
  for (const { mesh } of [big, tag, boat, animated, slime]) expect(mesh.layers.mask).toBe(1)
  // the inner layer of a skin: what is half transparent is solid there
  slime.material.transparent = false
  slime.material.needsUpdate = true
  batch.changed(slime.root)
  slime.material.map = loaded()
  expect(draw()).toHaveLength(1)
})
