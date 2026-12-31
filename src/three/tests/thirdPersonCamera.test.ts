import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  MIN_THIRD_PERSON_BODY_CLEARANCE,
  placeThirdPersonCamera,
  resetThirdPersonCamera,
  THIRD_PERSON_DISTANCE,
  thirdPersonDirection,
  thirdPersonDistance
} from '../thirdPersonCamera'

const eye = { x: 0.5, y: 65.6, z: 0.5 }
const air = () => false
/** Solid from this z on. */
const wallFrom = (z: number) => (_x: number, _y: number, bz: number) => bz >= z

describe('thirdPersonDistance', () => {
  it('is the full distance in the open, for both views', () => {
    expect(thirdPersonDistance(eye, 'third_person_back', 0.7, -0.4, air)).toBe(THIRD_PERSON_DISTANCE)
    expect(thirdPersonDistance(eye, 'third_person_front', 0.7, -0.4, air)).toBe(THIRD_PERSON_DISTANCE)
  })

  it('stops before a wall on the side the camera is on', () => {
    // yaw 0 looks to -z, so the back view camera is towards +z: wall face at z = 3, minus the 0.25 radius
    expect(thirdPersonDistance(eye, 'third_person_back', 0, 0, wallFrom(3))).toBeCloseTo(2.25)
    expect(thirdPersonDistance(eye, 'third_person_front', 0, 0, wallFrom(3))).toBe(THIRD_PERSON_DISTANCE)
    expect(thirdPersonDistance(eye, 'third_person_front', Math.PI, 0, wallFrom(3))).toBeCloseTo(2.25)
  })

  it('stays out of the player head when squeezed against a wall', () => {
    expect(thirdPersonDistance(eye, 'third_person_back', 0, 0, wallFrom(1))).toBe(MIN_THIRD_PERSON_BODY_CLEARANCE)
  })
})

describe('placeThirdPersonCamera', () => {
  const rig = (yaw: number, pitch: number) => {
    const container = new THREE.Object3D()
    container.rotation.set(pitch, yaw, 0, 'YXZ')
    const camera = new THREE.PerspectiveCamera()
    container.add(camera)
    return { container, camera }
  }

  it.each(['third_person_back', 'third_person_front'] as const)('%s: the camera is where the raycast went and looks at the eye', perspective => {
    for (const [yaw, pitch] of [
      [0, 0],
      [2.1, 0.7],
      [-0.6, -1.2]
    ] as const) {
      const { camera } = rig(yaw, pitch)
      placeThirdPersonCamera(camera, perspective, 3)
      const toCamera = thirdPersonDirection(perspective, yaw, pitch, new THREE.Vector3())
      const position = camera.getWorldPosition(new THREE.Vector3())
      expect(position.distanceTo(toCamera.clone().multiplyScalar(3))).toBeLessThan(1e-6)
      expect(camera.getWorldDirection(new THREE.Vector3()).dot(toCamera)).toBeCloseTo(-1)
    }
  })

  it('reset goes back to the eye and leaves the view bobbing offset alone', () => {
    const { camera } = rig(0, 0)
    placeThirdPersonCamera(camera, 'third_person_front', 4)
    camera.position.x = 0.03
    camera.position.y = -0.02
    resetThirdPersonCamera(camera)
    expect(camera.position.toArray()).toEqual([0.03, -0.02, 0])
    expect(camera.rotation.y).toBe(0)
  })
})
