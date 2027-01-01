import type * as THREE from 'three'
import { createCanvas } from '../../../lib/utils'
import { type AtlasPlace, type Picture, PictureAtlas } from '../../blockEntities/pictureAtlas'

/** A bigger one is the texture of all blocks or items, of which a mesh shows a small part. */
const MAX_PICTURE_SIZE = 256
/** Everything in between is half transparent. */
const INVISIBLE_ALPHA = 25
const OPAQUE_ALPHA = 250

export type EntityPicture = { place: AtlasPlace; /** Has half transparent pixels. */ isSoft: boolean }

type Known = { version: number; picture?: EntityPicture }

const keyOf = ({ width, height, pixels }: Picture): string => {
  const words = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height)
  let a = 0x81_1c_9d_c5
  let b = 0x9e_37_79_b9
  for (const word of words) {
    a = Math.imul(a ^ word, 0x01_00_01_93)
    b = Math.imul(b ^ (word >>> 7) ^ (word << 11), 0x85_eb_ca_6b) + 1
  }
  return `${width} ${height} ${a} ${b}`
}

/** The pictures of mobs, skins and armour in one texture. The same picture is in it once, however many textures have it. */
export class EntityPictures {
  readonly atlas = new PictureAtlas(2048, false)
  /** One did not fit. */
  isFull = false
  private known = new WeakMap<object, Known>()
  private readonly soft = new Map<string, boolean>()

  /** Nothing when it is not loaded, or does not fit. */
  get(texture: THREE.Texture): EntityPicture | undefined {
    const { source } = texture
    const known = this.known.get(source)
    if (known?.version === source.version) return known.picture
    const picture = this.read(source.data)
    this.known.set(source, { version: source.version, picture })
    return picture
  }

  clear(): void {
    this.atlas.clear()
    this.soft.clear()
    this.known = new WeakMap()
    this.isFull = false
  }

  private read(image: unknown): EntityPicture | undefined {
    const { width, height } = (image ?? {}) as Partial<ImageBitmap>
    if (!width || !height || width > MAX_PICTURE_SIZE || height > MAX_PICTURE_SIZE || ArrayBuffer.isView((image as ImageData).data)) return undefined
    const context = createCanvas(width, height).getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D
    context.drawImage(image as CanvasImageSource, 0, 0)
    const { data: pixels } = context.getImageData(0, 0, width, height)
    const picture = { width, height, pixels }
    const key = keyOf(picture)
    let place = this.atlas.get(key)
    if (!place) {
      place = this.atlas.add(key, picture)
      if (!place) {
        this.isFull = true
        return undefined
      }
      let isSoft = false
      for (let i = 3; i < pixels.length && !isSoft; i += 4) isSoft = pixels[i]! > INVISIBLE_ALPHA && pixels[i]! < OPAQUE_ALPHA
      this.soft.set(key, isSoft)
    }
    return { place, isSoft: this.soft.get(key)! }
  }
}
