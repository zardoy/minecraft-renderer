import * as THREE from 'three'
import type { AtlasPlace } from '../../blockEntities/pictureAtlas'

/** The vertices of one mesh, with its picture at its place in the atlas. */
export type PartShape = {
  positions: ArrayLike<number>
  normals: ArrayLike<number>
  /** In pixels of the atlas. */
  uvs: Float32Array
  indices: ArrayLike<number>
  /** Which of `bones` moves a vertex. Without: the mesh itself does. */
  vertexBones?: Uint16Array
  /** Places in the skeleton of the bones that have vertices, the others need no matrix. */
  bones?: number[]
}

/** Coordinates this close to the edge of a picture are on it. */
const NEAR = 1e-4

/** One coordinate, within the picture. `repeat`: which copy of a repeated picture it is in. */
const within = (value: number, repeat: number, wrapping: THREE.Wrapping) => {
  const inside = value - repeat
  return wrapping === THREE.MirroredRepeatWrapping && repeat % 2 !== 0 ? 1 - inside : inside
}

/** Nothing when a triangle goes over the edge of the picture: that only works with a texture of its own. */
export function atlasUvs(
  uv: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  indices: ArrayLike<number>,
  map: THREE.Texture,
  place: AtlasPlace
): Float32Array | undefined {
  if (map.rotation !== 0) return undefined
  const result = new Float32Array(uv.count * 2).fill(Number.NaN)
  const axes = [
    { repeat: map.repeat.x, offset: map.offset.x, wrapping: map.wrapS, read: (i: number) => uv.getX(i) },
    { repeat: map.repeat.y, offset: map.offset.y, wrapping: map.wrapT, read: (i: number) => uv.getY(i) }
  ]
  for (let i = 0; i < indices.length; i += 3) {
    for (const [axis, { repeat, offset, wrapping, read }] of axes.entries()) {
      const values = [0, 1, 2].map(corner => read(indices[i + corner]!) * repeat + offset)
      const copy = Math.floor(Math.min(...values) + NEAR)
      if (Math.max(...values) - copy > 1 + NEAR || (copy !== 0 && wrapping === THREE.ClampToEdgeWrapping)) return undefined
      for (const [corner, value] of values.entries()) {
        let inside = Math.min(Math.max(within(value, copy, wrapping), 0), 1)
        if (axis === 1 && map.flipY) inside = 1 - inside
        const pixel = axis === 0 ? place.x + inside * place.width : place.y + inside * place.height
        const at = indices[i + corner]! * 2 + axis
        // a vertex of two triangles that are in different copies of the picture
        if (Math.abs(result[at]! - pixel) > 0.01) return undefined
        result[at] = pixel
      }
    }
  }
  return result
}

const NOTHING_MOVED = new THREE.Matrix4()

const indicesOf = (geometry: THREE.BufferGeometry): ArrayLike<number> =>
  geometry.index?.array ?? Uint32Array.from({ length: geometry.getAttribute('position').count }, (_, i) => i)

const numbersOf = (attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): ArrayLike<number> | undefined =>
  attribute instanceof THREE.BufferAttribute && !attribute.normalized ? attribute.array : undefined

/** Nothing when the mesh cannot be drawn together with others. */
export function partShape(mesh: THREE.Mesh, map: THREE.Texture, place: AtlasPlace): PartShape | undefined {
  const { geometry } = mesh
  if (Object.keys(geometry.morphAttributes).length > 0) return undefined
  const { position, normal, uv, skinIndex, skinWeight } = geometry.attributes
  const positions = position && numbersOf(position)
  const normals = normal && numbersOf(normal)
  if (!positions || !normals || !uv) return undefined
  const indices = indicesOf(geometry)
  const uvs = atlasUvs(uv, indices, map, place)
  if (!uvs) return undefined
  if (!(mesh instanceof THREE.SkinnedMesh)) return { positions, normals, uvs, indices }

  if (!skinIndex || !skinWeight || !mesh.bindMatrix.equals(NOTHING_MOVED)) return undefined
  const bones: number[] = []
  const vertexBones = new Uint16Array(position.count)
  for (let i = 0; i < position.count; i++) {
    if (skinWeight.getX(i) !== 1) return undefined
    const bone = skinIndex.getX(i)
    let place = bones.indexOf(bone)
    if (place === -1) place = bones.push(bone) - 1
    vertexBones[i] = place
  }
  return { positions, normals, uvs, indices, vertexBones, bones }
}
