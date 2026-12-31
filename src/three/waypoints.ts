import * as THREE from 'three'
import type { SceneOrigin } from './sceneOrigin'
import { createWaypointSprite, type WaypointSprite } from './waypointSprite'

interface Waypoint {
  id: string
  x: number
  y: number
  z: number
  minDistance: number
  maxDistance: number
  color: number
  label?: string
  sprite: WaypointSprite
}

interface WaypointOptions {
  color?: number
  label?: string
  minDistance?: number
  maxDistance?: number
  metadata?: any
}

/** What the waypoints need from a world renderer. */
export type WaypointsHost = {
  /** World coordinates. */
  getCameraPosition(): THREE.Vector3
  readonly camera: THREE.PerspectiveCamera
  readonly sceneOrigin: SceneOrigin
  readonly renderer: {
    autoClear: boolean
    getSize(target: THREE.Vector2): THREE.Vector2
    render(scene: THREE.Scene, camera: THREE.Camera): void
  }
}

export class WaypointsRenderer {
  private readonly waypoints = new Map<string, Waypoint>()
  private readonly waypointScene = new THREE.Scene()

  constructor(private readonly worldRenderer: WaypointsHost) {}

  /** Every frame: the scene moves with the camera, so a waypoint that skips one jumps. */
  private updateWaypoints() {
    const playerPos = this.worldRenderer.getCameraPosition()
    // the sprites are placed relative to the scene origin, so the camera has to be as well
    const { sceneOrigin } = this.worldRenderer
    const cameraInScene = new THREE.Vector3(sceneOrigin.toSceneX(playerPos.x), sceneOrigin.toSceneY(playerPos.y), sceneOrigin.toSceneZ(playerPos.z))
    const sizeVec = this.worldRenderer.renderer.getSize(new THREE.Vector2())

    for (const waypoint of this.waypoints.values()) {
      const waypointPos = new THREE.Vector3(waypoint.x, waypoint.y, waypoint.z)
      const distance = playerPos.distanceTo(waypointPos)
      const visible = (!waypoint.minDistance || distance >= waypoint.minDistance) && (waypoint.maxDistance === Infinity || distance <= waypoint.maxDistance)

      waypoint.sprite.setVisible(visible)

      if (visible) {
        // Update position
        waypoint.sprite.setPosition(sceneOrigin.toSceneX(waypoint.x), sceneOrigin.toSceneY(waypoint.y), sceneOrigin.toSceneZ(waypoint.z))
        waypoint.sprite.updateForCamera(cameraInScene, this.worldRenderer.camera, sizeVec.width, sizeVec.height)
      }
    }
  }

  /** `camera`: the eye to draw for in VR, else the world renderer's. `renderer`: another one than that of the world renderer. */
  render(camera: THREE.Camera = this.worldRenderer.camera, renderer: Pick<WaypointsHost['renderer'], 'autoClear' | 'render'> = this.worldRenderer.renderer) {
    if (this.waypoints.size === 0) return

    // Update waypoint scaling
    this.updateWaypoints()

    // over the finished frame: without a hand pass before it, autoClear can still be on
    const { autoClear } = renderer
    renderer.autoClear = false
    renderer.render(this.waypointScene, camera)
    renderer.autoClear = autoClear
  }

  // Removed sprite/label texture creation. Use utils/waypointSprite.ts

  addWaypoint(id: string, x: number, y: number, z: number, options: WaypointOptions = {}) {
    // Remove existing waypoint if it exists
    this.removeWaypoint(id)

    const color = options.color ?? 0xff_00_00
    const { label, metadata } = options
    const minDistance = options.minDistance ?? 0
    const maxDistance = options.maxDistance ?? Infinity

    const sprite = createWaypointSprite({
      position: new THREE.Vector3(x, y, z),
      color,
      label: label || id,
      metadata
    })
    sprite.enableOffscreenArrow(true)
    sprite.setArrowParent(this.waypointScene)

    this.waypointScene.add(sprite.group)

    this.waypoints.set(id, {
      id,
      x: x + 0.5,
      y: y + 0.5,
      z: z + 0.5,
      minDistance,
      maxDistance,
      color,
      label,
      sprite
    })
  }

  removeWaypoint(id: string) {
    const waypoint = this.waypoints.get(id)
    if (waypoint) {
      this.waypointScene.remove(waypoint.sprite.group)
      waypoint.sprite.dispose()
      this.waypoints.delete(id)
    }
  }

  clear() {
    for (const id of this.waypoints.keys()) {
      this.removeWaypoint(id)
    }
  }

  testWaypoint() {
    this.addWaypoint('Test Point', 0, 70, 0, { color: 0x00_ff_00, label: 'Test Point' })
    this.addWaypoint('Spawn', 0, 64, 0, { color: 0xff_ff_00, label: 'Spawn' })
    this.addWaypoint('Far Point', 100, 70, 100, { color: 0x00_00_ff, label: 'Far Point' })
    this.addWaypoint('Far Point 2', 180, 170, 100, { color: 0x00_00_ff, label: 'Far Point 2' })
    this.addWaypoint('Far Point 3', 1000, 100, 1000, { color: 0x00_00_ff, label: 'Far Point 3' })
  }

  getWaypoint(id: string): Waypoint | undefined {
    return this.waypoints.get(id)
  }

  getAllWaypoints(): Waypoint[] {
    return [...this.waypoints.values()]
  }

  setWaypointColor(id: string, color: number) {
    const waypoint = this.waypoints.get(id)
    if (waypoint) {
      waypoint.sprite.setColor(color)
      waypoint.color = color
    }
  }

  setWaypointLabel(id: string, label?: string) {
    const waypoint = this.waypoints.get(id)
    if (waypoint) {
      waypoint.label = label
      waypoint.sprite.setLabel(label)
    }
  }
}
