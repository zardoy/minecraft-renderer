import * as THREE from 'three'
import type { PartShape } from './partShape'
import { Ranges } from './ranges'

/** One mesh of an entity that is drawn here. */
export type DrawnPart = {
  mesh: THREE.Mesh
  /** Everything up to this one has to be visible. */
  root: THREE.Object3D
  shape: PartShape
  color: THREE.Color
  vertexStart: number
  indexStart: number
  matrixStart: number
  isShown: boolean
}

const FIRST_CAPACITY = { vertices: 2048, indices: 3072, matrices: 64 }

const vertexCount = (shape: PartShape) => shape.uvs.length / 2
const matrixCount = (shape: PartShape) => shape.bones?.length ?? 1

const isVisible = (object: THREE.Object3D, root: THREE.Object3D) => {
  // entities are taken out of the scene while they are switched off
  if (!root.parent) return false
  for (let current: THREE.Object3D | null = object; current; current = current.parent) {
    if (!current.visible) return false
    if (current === root) return true
  }
  return false
}

/** Both without perspective. `to`: where in `all` the product goes. */
function writeProduct(a: number[], b: number[], all: Float32Array, to: number): void {
  for (let column = 0; column < 16; column += 4) {
    const x = b[column]!
    const y = b[column + 1]!
    const z = b[column + 2]!
    const isPosition = column === 12 ? 1 : 0
    all[to + column] = a[0]! * x + a[4]! * y + a[8]! * z + a[12]! * isPosition
    all[to + column + 1] = a[1]! * x + a[5]! * y + a[9]! * z + a[13]! * isPosition
    all[to + column + 2] = a[2]! * x + a[6]! * y + a[10]! * z + a[14]! * isPosition
    all[to + column + 3] = isPosition
  }
}

/**
 * three.js gives the matrices of a skeleton to the graphics card in one texture, with both of its renderers, and asks for them after
 * it has moved all objects: here they are those of all parts.
 */
class PartMatrices extends THREE.Skeleton {
  constructor(
    count: number,
    private readonly parts: Set<DrawnPart>
  ) {
    const none: THREE.Bone[] = Array.from({ length: count })
    super(none, [])
    this.boneInverses = []
  }

  override calculateInverses(): void {}

  override update(): void {
    const matrices = this.boneMatrices as Float32Array | null
    if (!matrices) return
    for (const part of this.parts) {
      const isShown = isVisible(part.mesh, part.root)
      if (isShown) this.write(part, matrices)
      // nothing is left of it at size 0
      else if (part.isShown) matrices.fill(0, part.matrixStart * 16, (part.matrixStart + matrixCount(part.shape)) * 16)
      part.isShown = isShown
    }
    if (this.boneTexture) this.boneTexture.needsUpdate = true
  }

  private write({ mesh, shape, matrixStart }: DrawnPart, matrices: Float32Array): void {
    if (!shape.bones) {
      const { elements } = mesh.matrixWorld
      for (let i = 0; i < 16; i++) matrices[matrixStart * 16 + i] = elements[i]!
      return
    }
    const { bones, boneInverses } = (mesh as THREE.SkinnedMesh).skeleton
    for (let i = 0; i < shape.bones.length; i++) {
      const bone = shape.bones[i]!
      writeProduct(bones[bone]!.matrixWorld.elements, boneInverses[bone]!.elements, matrices, (matrixStart + i) * 16)
    }
  }
}

/** Many parts of entities in one draw call: each part has a copy of its vertices, and every bone a matrix of its own. */
export class PartsMesh {
  readonly mesh: THREE.SkinnedMesh<THREE.BufferGeometry, THREE.Material>
  private readonly parts = new Set<DrawnPart>()
  private vertices!: Ranges
  private indices!: Ranges
  private matrices!: Ranges

  constructor(material: THREE.Material) {
    this.mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(), material)
    this.mesh.name = 'entity_parts'
    this.mesh.frustumCulled = false
    // three.js asks for it to sort what it draws, and would go through all vertices for it
    this.mesh.boundingSphere = new THREE.Sphere()
    // the matrices are already those of the world
    this.mesh.bindMode = THREE.DetachedBindMode
    this.mesh.matrixAutoUpdate = false
    this.mesh.raycast = () => {}
    this.makeRoom(FIRST_CAPACITY.vertices, FIRST_CAPACITY.indices, FIRST_CAPACITY.matrices)
  }

  add(mesh: THREE.Mesh, root: THREE.Object3D, shape: PartShape): DrawnPart {
    const part: DrawnPart = { mesh, root, shape, color: new THREE.Color(Number.NaN, 0, 0), vertexStart: 0, indexStart: 0, matrixStart: 0, isShown: false }
    if (!this.place(part)) {
      const needed = { vertices: vertexCount(shape), indices: shape.indices.length, matrices: matrixCount(shape) }
      for (const { shape } of this.parts) {
        needed.vertices += vertexCount(shape)
        needed.indices += shape.indices.length
        needed.matrices += matrixCount(shape)
      }
      const { vertices, indices, matrices } = this
      const room = (count: number, { capacity }: Ranges) => (count * 1.5 > capacity ? capacity * 2 ** Math.ceil(Math.log2((count * 1.5) / capacity)) : capacity)
      this.makeRoom(room(needed.vertices, vertices), room(needed.indices, indices), room(needed.matrices, matrices))
      for (const other of this.parts) this.place(other)
      this.place(part)
    }
    this.parts.add(part)
    this.partsChanged()
    return part
  }

  remove(part: DrawnPart): void {
    if (!this.parts.delete(part)) return
    const { shape, vertexStart, indexStart, matrixStart } = part
    const index = this.mesh.geometry.index!
    ;(index.array as Uint32Array).fill(0, indexStart, indexStart + shape.indices.length)
    changed(index, indexStart, shape.indices.length)
    this.vertices.giveBack(vertexStart, vertexCount(shape))
    this.indices.giveBack(indexStart, shape.indices.length)
    this.matrices.giveBack(matrixStart, matrixCount(shape))
    this.partsChanged()
  }

  setColor(part: DrawnPart, color: THREE.Color): void {
    if (part.color.equals(color)) return
    part.color.copy(color)
    this.writeColor(part)
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
    this.mesh.skeleton.dispose()
  }

  private partsChanged(): void {
    this.mesh.visible = this.parts.size > 0
    this.mesh.geometry.setDrawRange(0, this.indices.end)
  }

  private makeRoom(vertices: number, indices: number, matrices: number): void {
    this.vertices = new Ranges(vertices)
    this.indices = new Ranges(indices)
    this.matrices = new Ranges(matrices)
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertices * 3), 3))
    geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(vertices * 3), 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(vertices * 2), 2))
    geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(vertices * 4).fill(255), 4, true))
    geometry.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint16Array(vertices * 4), 4))
    const weights = new Uint8Array(vertices * 4)
    for (let i = 0; i < weights.length; i += 4) weights[i] = 255
    geometry.setAttribute('skinWeight', new THREE.BufferAttribute(weights, 4, true))
    geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1))
    this.mesh.geometry.dispose()
    this.mesh.geometry = geometry
    this.mesh.skeleton?.dispose()
    this.mesh.bind(new PartMatrices(matrices, this.parts), new THREE.Matrix4())
  }

  private place(part: DrawnPart): boolean {
    const { shape } = part
    const count = vertexCount(shape)
    const vertexStart = this.vertices.take(count)
    const indexStart = this.indices.take(shape.indices.length)
    const matrixStart = this.matrices.take(matrixCount(shape))
    // not given back: everything gets a new place then
    if (vertexStart === undefined || indexStart === undefined || matrixStart === undefined) return false
    Object.assign(part, { vertexStart, indexStart, matrixStart, isShown: true })

    const { position, normal, uv, skinIndex } = this.mesh.geometry.attributes as Record<string, THREE.BufferAttribute>
    for (const [attribute, values] of [[position, shape.positions] as const, [normal, shape.normals] as const, [uv, shape.uvs] as const]) {
      attribute!.array.set(values, vertexStart * attribute!.itemSize)
      changed(attribute!, vertexStart, count)
    }
    for (let i = 0; i < count; i++) skinIndex!.array[(vertexStart + i) * 4] = matrixStart + (shape.vertexBones?.[i] ?? 0)
    changed(skinIndex!, vertexStart, count)
    const index = this.mesh.geometry.index!
    for (let i = 0; i < shape.indices.length; i++) index.array[indexStart + i] = vertexStart + shape.indices[i]!
    changed(index, indexStart, shape.indices.length)
    if (!Number.isNaN(part.color.r)) this.writeColor(part)
    return true
  }

  private writeColor({ color, vertexStart, shape }: DrawnPart): void {
    const attribute = this.mesh.geometry.getAttribute('color') as THREE.BufferAttribute
    const count = vertexCount(shape)
    const byte = (value: number) => Math.round(Math.min(Math.max(value, 0), 1) * 255)
    const rgb = [byte(color.r), byte(color.g), byte(color.b), 255]
    for (let i = vertexStart * 4; i < (vertexStart + count) * 4; i++) attribute.array[i] = rgb[i % 4]!
    changed(attribute, vertexStart, count)
  }
}

/** Sends only this part of it to the graphics card. */
function changed(attribute: THREE.BufferAttribute, start: number, count: number): void {
  attribute.addUpdateRange(start * attribute.itemSize, count * attribute.itemSize)
  attribute.needsUpdate = true
}
