import * as THREE from 'three'
import { beforeEach, expect, test, vi } from 'vitest'
import { SceneOrigin } from '../sceneOrigin'
import { WaypointsRenderer, type WaypointsHost } from '../waypoints'

const updateForCamera = vi.fn()
const setPosition = vi.fn()

vi.mock('../waypointSprite', () => ({
  createWaypointSprite: () => ({
    group: new THREE.Group(),
    enableOffscreenArrow() {},
    setArrowParent() {},
    setVisible() {},
    dispose() {},
    setPosition,
    updateForCamera
  })
}))

function createHost(cameraWorld: THREE.Vector3) {
  const scene = new THREE.Scene()
  const sceneOrigin = new SceneOrigin(scene)
  sceneOrigin.update(cameraWorld.x, cameraWorld.y, cameraWorld.z)
  const camera = new THREE.PerspectiveCamera()
  camera.position.set(sceneOrigin.toSceneX(cameraWorld.x), sceneOrigin.toSceneY(cameraWorld.y), sceneOrigin.toSceneZ(cameraWorld.z))
  camera.updateMatrixWorld(true)
  const clearedWith: boolean[] = []
  const renderer: WaypointsHost['renderer'] = {
    autoClear: true,
    getSize: target => target.set(1000, 500),
    render() {
      clearedWith.push(this.autoClear)
    }
  }
  return { host: { getCameraPosition: () => cameraWorld.clone(), camera, sceneOrigin, renderer } satisfies WaypointsHost, clearedWith }
}

beforeEach(() => {
  updateForCamera.mockClear()
  setPosition.mockClear()
})

test('size and distance label use the real distance, also far from 0,0', () => {
  const { host } = createHost(new THREE.Vector3(5000.5, 70.5, -3000.5))
  const waypoints = new WaypointsRenderer(host)
  waypoints.addWaypoint('a', 5030, 70, -3041)
  waypoints.render()

  const [cameraInScene] = updateForCamera.mock.calls[0]!
  const placed = new THREE.Vector3(...(setPosition.mock.calls[0] as [number, number, number]))
  expect(cameraInScene.distanceTo(placed)).toBeCloseTo(50, 3)
})

test('follows the camera every frame', () => {
  const { host } = createHost(new THREE.Vector3(0, 70, 0))
  const waypoints = new WaypointsRenderer(host)
  waypoints.addWaypoint('a', 10, 70, 0)
  for (let i = 0; i < 3; i++) waypoints.render()
  expect(setPosition).toHaveBeenCalledTimes(3)
})

test('does not clear the finished frame, and leaves autoClear as it was', () => {
  const { host, clearedWith } = createHost(new THREE.Vector3(0, 70, 0))
  const waypoints = new WaypointsRenderer(host)
  waypoints.addWaypoint('a', 10, 70, 0)
  waypoints.render()
  expect(clearedWith).toEqual([false])
  expect(host.renderer.autoClear).toBe(true)
})
