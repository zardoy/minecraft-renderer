import * as THREE from 'three'
import { expect, test, vi } from 'vitest'

const position = new THREE.Vector3()
const updateForCamera = vi.fn()
vi.mock('./waypointSprite', () => ({
  createWaypointSprite: () => ({
    group: new THREE.Group(),
    enableOffscreenArrow() {},
    setArrowParent() {},
    setVisible() {},
    setPosition: (x: number, y: number, z: number) => position.set(x, y, z),
    updateForCamera
  })
}))

test('the distance of a waypoint is right when the scene origin is not at 0', async () => {
  const { WaypointsRenderer } = await import('./waypoints')
  const origin = { x: 60, y: 70, z: -640 }
  const waypoints = new WaypointsRenderer({
    getCameraPosition: () => new THREE.Vector3(64.5, 78.5, -639.5),
    sceneOrigin: { toSceneX: (x: number) => x - origin.x, toSceneY: (y: number) => y - origin.y, toSceneZ: (z: number) => z - origin.z },
    renderer: { getSize: (size: THREE.Vector2) => size.set(100, 100), render() {} },
    camera: new THREE.PerspectiveCamera()
  } as any)
  waypoints.addWaypoint('base', 94, 78, -600, {})
  waypoints.render()
  const camera: THREE.Vector3 = updateForCamera.mock.calls[0][0]
  expect(camera.distanceTo(position)).toBeCloseTo(50)
})
