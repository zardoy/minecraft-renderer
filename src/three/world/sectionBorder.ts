import * as THREE from 'three'
import type { SceneOrigin } from '../sceneOrigin'

/** Yellow outline of a 16³ section (the chunk borders debug view). The section's centre is in world coordinates. */
export function createSectionBorder(scene: THREE.Object3D, sceneOrigin: SceneOrigin, centerX: number, centerY: number, centerZ: number): THREE.BoxHelper {
  const box = new THREE.Mesh(new THREE.BoxGeometry(16, 16, 16))
  const border = new THREE.BoxHelper(box, 0xff_ff_00)
  border.name = 'helper'
  // Directly in the scene and tracked by sceneOrigin: stays at its world position while the origin follows the camera.
  sceneOrigin.track(border, { updateMatrix: true })
  border.position.set(centerX, centerY, centerZ)
  border.updateMatrix()
  scene.add(border)
  return border
}

export function disposeSectionBorder(sceneOrigin: SceneOrigin, border: THREE.BoxHelper): void {
  sceneOrigin.removeAndUntrack(border)
  border.geometry.dispose()
  ;(border.material as THREE.Material).dispose()
}

/** Borders of many sections by section key, for a renderer without per-section scene objects. */
export class SectionBorders {
  private readonly borders = new Map<string, THREE.BoxHelper>()

  constructor(
    private readonly scene: THREE.Object3D,
    private readonly sceneOrigin: SceneOrigin
  ) {}

  get size(): number {
    return this.borders.size
  }

  /** `key` is the section's lowest corner, "x,y,z". */
  set(key: string, shown: boolean): void {
    const border = this.borders.get(key)
    if (shown === !!border) return
    if (border) {
      disposeSectionBorder(this.sceneOrigin, border)
      this.borders.delete(key)
      return
    }
    const [x = 0, y = 0, z = 0] = key.split(',').map(Number)
    this.borders.set(key, createSectionBorder(this.scene, this.sceneOrigin, x + 8, y + 8, z + 8))
  }

  clear(): void {
    for (const border of this.borders.values()) disposeSectionBorder(this.sceneOrigin, border)
    this.borders.clear()
  }
}
