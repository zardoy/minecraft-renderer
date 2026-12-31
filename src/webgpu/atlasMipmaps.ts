/**
 * Smaller versions (8, 4, 2 and 1 px per tile) of the blocks atlas, for faces that are far away. At full size the picture skips most
 * texels of such a face, other ones with every movement, and the surface flickers.
 *
 * They live in a texture of their own: everything else that uses the atlas (entities, items) stays as it is, and without the setting
 * nothing is allocated. Tiles are 16 px and aligned, so no level mixes two of them. A third of the atlas in size (1.3 MB for 1024 px).
 */

import * as THREE from 'three/webgpu'

const TILE = 16
export const MAX_MIPMAP_LEVELS = 4
/** Tiles with a texel below this are discarded in places (`alphaTest` of the quad shader): averaging would close their holes. */
const MIN_ALPHA = 26

type Pixels = { data: Uint8Array<ArrayBuffer>; width: number; height: number }

/** Half the size. Brightness is averaged as light (squares, close to sRGB), see-through texels count less. */
export function halve({ data, width, height }: Pixels): Pixels {
  const w = width >> 1
  const h = height >> 1
  const out = new Uint8Array(w * h * 4)
  const row = width * 4
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = (y * 2 * width + x * 2) * 4
      const b = a + 4
      const c = a + row
      const d = c + 4
      const wa = data[a + 3]!
      const wb = data[b + 3]!
      const wc = data[c + 3]!
      const wd = data[d + 3]!
      const sum = wa + wb + wc + wd
      if (sum === 0) continue
      const o = (y * w + x) * 4
      for (let i = 0; i < 3; i++) {
        out[o + i] = Math.sqrt((data[a + i]! ** 2 * wa + data[b + i]! ** 2 * wb + data[c + i]! ** 2 * wc + data[d + i]! ** 2 * wd) / sum) + 0.5
      }
      out[o + 3] = sum / 4 + 0.5
    }
  }
  return { data: out, width: w, height: h }
}

/** Levels 1..4 of an image made of whole tiles. Tiles with holes are left empty (alpha 0): the shaders then stay at full size. */
export function buildLevels(source: Pixels): Pixels[] {
  const { width, height } = source
  const data = source.data.slice()
  for (let ty = 0; ty + TILE <= height; ty += TILE) {
    for (let tx = 0; tx + TILE <= width; tx += TILE) {
      if (!hasHoles(data, width, tx, ty)) continue
      for (let y = ty; y < ty + TILE; y++) data.fill(0, (y * width + tx) * 4, (y * width + tx + TILE) * 4)
    }
  }
  const levels: Pixels[] = []
  let level: Pixels = { data, width, height }
  for (let i = 0; i < MAX_MIPMAP_LEVELS; i++) levels.push((level = halve(level)))
  return levels
}

function hasHoles(data: Uint8Array, width: number, tx: number, ty: number): boolean {
  for (let y = ty; y < ty + TILE; y++) {
    for (let x = tx; x < tx + TILE; x++) if (data[(y * width + x) * 4 + 3]! < MIN_ALPHA) return true
  }
  return false
}

export const readPixels = (image: ImageBitmap): Pixels | undefined => {
  const context = new OffscreenCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true })
  if (!context) return undefined
  context.drawImage(image, 0, 0)
  const { data } = context.getImageData(0, 0, image.width, image.height)
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width: image.width, height: image.height }
}

export class AtlasMipmaps {
  /** Level 0 of this texture is level 1 of the atlas. */
  readonly texture: THREE.DataTexture

  constructor(levels: Pixels[]) {
    const [first] = levels
    this.texture = new THREE.DataTexture(first!.data, first!.width, first!.height)
    this.texture.mipmaps = levels as any
    this.texture.generateMipmaps = false
    // only the GPU needs the pixels: three keeps the texture's size, the rest can go
    this.texture.onUpdate = () => {
      for (const level of [...levels, this.texture.image]) level.data = new Uint8Array(0)
      this.texture.onUpdate = null
    }
    this.texture.needsUpdate = true
  }

  /** Undefined where the atlas cannot be read or is not made of 16 px tiles: blocks then look as without mipmaps. */
  static of(atlas: THREE.Texture): AtlasMipmaps | undefined {
    const image = atlas.image as ImageBitmap
    if (typeof OffscreenCanvas === 'undefined' || image.width % TILE || image.height % TILE) return undefined
    const pixels = readPixels(image)
    return pixels && new AtlasMipmaps(buildLevels(pixels))
  }

  /** The next frame of an animated texture, at its place in the atlas. */
  write(renderer: THREE.WebGPURenderer, x: number, y: number, frame: Pixels): void {
    if ((x | y | frame.width | frame.height) % TILE) return
    // uploads the first frames before this one, not after
    renderer.initTexture(this.texture)
    const { device } = renderer.backend as any
    const { texture } = (renderer.backend as any).get(this.texture)
    if (!texture) return
    buildLevels(frame).forEach(({ data, width, height }, mipLevel) => {
      const origin = [x >> (mipLevel + 1), y >> (mipLevel + 1)]
      device.queue.writeTexture({ texture, mipLevel, origin }, data, { bytesPerRow: width * 4, rowsPerImage: height }, [width, height])
    })
  }

  dispose(): void {
    this.texture.dispose()
  }
}
