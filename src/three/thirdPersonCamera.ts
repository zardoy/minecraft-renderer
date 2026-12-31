import * as THREE from 'three'
import type { CameraPerspective } from '../playerState/types'
import { raycastVoxelSolid } from './thirdPersonVoxelRaycast'

/** Eye to camera distance with nothing in the way. */
export const THIRD_PERSON_DISTANCE = 4
/** Swept-sphere radius for camera collision (baked into voxel AABB expansion). */
const CAMERA_COLLISION_RADIUS = 0.25
/** Hard floor only guards zero/negative; never clamp up past a hit distance. */
const MIN_CAMERA_DISTANCE = 0.05
/** Eye→camera minimum so the lens stays outside the player head when a wall squeeze would pull closer. */
export const MIN_THIRD_PERSON_BODY_CLEARANCE = 0.4

const AXIS_X = new THREE.Vector3(1, 0, 0)
const AXIS_Y = new THREE.Vector3(0, 1, 0)
const _pitchQuat = new THREE.Quaternion()
const _yawQuat = new THREE.Quaternion()
const _direction = new THREE.Vector3()

export const isThirdPersonPerspective = (perspective: CameraPerspective): boolean => perspective === 'third_person_back' || perspective === 'third_person_front'

/** Unit vector from the eye to the camera: behind the player in the back view, in front in the front view. */
export function thirdPersonDirection(perspective: CameraPerspective, yaw: number, pitch: number, target: THREE.Vector3): THREE.Vector3 {
  _pitchQuat.setFromAxisAngle(AXIS_X, pitch)
  _yawQuat.setFromAxisAngle(AXIS_Y, yaw)
  target.set(0, 0, perspective === 'third_person_back' ? 1 : -1)
  return target.applyQuaternion(_yawQuat.multiply(_pitchQuat))
}

/** How far from the eye (world coordinates) the camera can go before a solid block stops it. */
export function thirdPersonDistance(
  eye: { x: number; y: number; z: number },
  perspective: CameraPerspective,
  yaw: number,
  pitch: number,
  isSolidBlock: (x: number, y: number, z: number) => boolean
): number {
  const direction = thirdPersonDirection(perspective, yaw, pitch, _direction)
  const hit = raycastVoxelSolid(
    eye.x,
    eye.y,
    eye.z,
    direction.x,
    direction.y,
    direction.z,
    THIRD_PERSON_DISTANCE,
    CAMERA_COLLISION_RADIUS,
    MIN_CAMERA_DISTANCE,
    isSolidBlock
  )
  return Math.max(Math.min(THIRD_PERSON_DISTANCE, hit?.distance ?? THIRD_PERSON_DISTANCE), MIN_THIRD_PERSON_BODY_CLEARANCE)
}

/** Places the camera inside its container, which sits at the eye and holds yaw and pitch. */
export function placeThirdPersonCamera(camera: THREE.Camera, perspective: CameraPerspective, distance: number): void {
  const front = perspective === 'third_person_front'
  camera.position.set(0, 0, front ? -distance : distance)
  // the front view looks back at the player
  camera.rotation.set(0, front ? Math.PI : 0, 0)
}

/** Back to first person. Only z: x and y belong to the view bobbing (CameraShake). */
export function resetThirdPersonCamera(camera: THREE.Camera): void {
  camera.position.z = 0
  camera.rotation.set(0, 0, 0)
}
