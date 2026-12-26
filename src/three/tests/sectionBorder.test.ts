import { expect, it } from 'vitest'
import * as THREE from 'three'
import { SceneOrigin } from '../sceneOrigin'
import { SectionBorders } from '../world/sectionBorder'

it('SectionBorders: one box around each section, pinned to the world, gone after clear', () => {
  const scene = new THREE.Scene()
  const origin = new SceneOrigin(scene)
  const borders = new SectionBorders(scene, origin)
  borders.set('16,-64,-32', true)
  borders.set('16,-64,-32', true)
  borders.set('0,0,0', true)
  borders.set('0,0,0', false)
  expect(scene.children).toHaveLength(1)

  origin.update(10, 20, 30)
  scene.updateMatrixWorld()
  const box = new THREE.Box3().setFromObject(scene.children[0]!)
  expect(box.min.toArray()).toEqual([16 - 10, -64 - 20, -32 - 30])
  expect(box.max.toArray()).toEqual([32 - 10, -48 - 20, -16 - 30])

  borders.clear()
  expect(scene.children).toHaveLength(0)
  expect(origin.trackedCount).toBe(0)
})
