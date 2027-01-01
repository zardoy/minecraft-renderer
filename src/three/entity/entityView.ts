import * as THREE from 'three'

/** The camera turns and its field of view changes a bit between this and the picture. */
const MARGIN = THREE.MathUtils.degToRad(10)
/** Everything in this direction or closer is in the picture. Rather too much than too little: three.js still looks at each mesh. */
export class EntityView {
  private readonly from = new THREE.Vector3()
  private readonly direction = new THREE.Vector3()
  private readonly toEntity = new THREE.Vector3()
  /** From the middle of the picture to its corner. */
  private halfAngle = Math.PI

  /** Once per frame. Without a camera: sees everything. */
  update(camera: THREE.PerspectiveCamera | undefined): void {
    if (!camera) {
      this.halfAngle = Math.PI
      return
    }
    camera.updateWorldMatrix(true, false)
    this.from.setFromMatrixPosition(camera.matrixWorld)
    this.direction.setFromMatrixColumn(camera.matrixWorld, 2).negate().normalize()
    const up = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)
    this.halfAngle = Math.atan(Math.hypot(up, up * camera.aspect)) + MARGIN
  }

  /** `position` in the scene. */
  sees(position: THREE.Vector3, radius: number): boolean {
    if (this.halfAngle === Math.PI) return true
    const { toEntity } = this
    toEntity.subVectors(position, this.from)
    const distance = toEntity.length()
    if (distance <= radius) return true
    return toEntity.angleTo(this.direction) <= this.halfAngle + Math.asin(radius / distance)
  }
}

/** Nothing below it gets new matrices while it is not visible: those are most of what an entity costs. */
export function restWhileHidden(entity: THREE.Object3D): void {
  entity.updateMatrixWorld = function (force) {
    if (this.visible) THREE.Object3D.prototype.updateMatrixWorld.call(this, force)
  }
}
