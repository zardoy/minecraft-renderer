import * as THREE from 'three'
import { tintColors } from '../../mesher-shared/tints'

/** The tint index of a cube face has 8 bits. */
const SIZE = 256

let texture: THREE.DataTexture | undefined

/** `tintColors` as a row of texels. One for all renderers. */
export const getTintPaletteTexture = (): THREE.DataTexture => {
  if (texture) return texture
  if (tintColors.length > SIZE) throw new Error(`${tintColors.length} tint colours do not fit into ${SIZE}`)
  const data = new Float32Array(SIZE * 4)
  for (const [index, color] of tintColors.entries()) data.set([...color, 1], index * 4)
  texture = new THREE.DataTexture(data, SIZE, 1, THREE.RGBAFormat, THREE.FloatType)
  texture.minFilter = texture.magFilter = THREE.NearestFilter
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping
  texture.needsUpdate = true
  return texture
}
