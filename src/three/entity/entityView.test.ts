import * as THREE from 'three'
import { expect, test } from 'vitest'
import { EntityView, restWhileHidden } from './entityView'

test('sees what is in front of the camera, and everything close', () => {
  const view = new EntityView()
  const sees = (x: number, y: number, z: number, radius = 3) => view.sees(new THREE.Vector3(x, y, z), radius)
  expect(sees(0, 0, 50)).toBe(true)

  const camera = new THREE.PerspectiveCamera(70, 16 / 9)
  const holder = new THREE.Group()
  holder.position.set(100, 0, 0)
  holder.add(camera)
  view.update(camera)
  expect([sees(100, 0, -50), sees(140, 0, -50), sees(100, 0, 50), sees(150, 0, 0), sees(100, 0, 2)]).toEqual([true, true, false, false, true])
  expect(sees(100, 0, 30, 31)).toBe(true)
  camera.rotation.y = Math.PI
  view.update(camera)
  expect([sees(100, 0, -50), sees(100, 0, 50)]).toEqual([false, true])

  // in VR
  view.update(undefined)
  expect(sees(100, 0, -50)).toBe(true)
})

test('moves its parts again when it is visible', () => {
  const scene = new THREE.Scene()
  const entity = new THREE.Group()
  const part = new THREE.Group()
  restWhileHidden(entity)
  scene.add(entity.add(part))
  entity.visible = false
  entity.position.x = 5
  scene.updateMatrixWorld()
  expect(part.matrixWorld.elements[12]).toBe(0)
  entity.visible = true
  scene.updateMatrixWorld()
  expect(part.matrixWorld.elements[12]).toBe(5)
})
