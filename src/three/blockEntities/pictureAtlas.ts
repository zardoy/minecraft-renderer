import * as THREE from 'three'

/** Where a picture is, in pixels. */
export type AtlasPlace = { x: number; y: number; width: number; height: number }

export type Picture = { width: number; height: number; /** RGBA, top row first. */ pixels: Uint8ClampedArray | Uint8Array }

/** How far the edge of a picture is repeated around it, so that its smaller copies do not take the colour of its neighbours. */
const SMOOTH_PADDING = 4
const SHARP_PADDING = 1
const FIRST_SIZE = 512
const MAX_SIZE = 2048

/**
 * Many small pictures in one texture: everything drawn with it takes one draw call. Rows from the top, each as high as its first
 * picture. Nothing is taken out again, a full atlas is emptied with `clear`.
 *
 * The pixels are kept in memory: they are sent again after the graphics device was lost.
 */
export class PictureAtlas {
  /** Coordinates are in pixels: they stay the same when the texture grows. */
  readonly texture: THREE.DataTexture
  private size = FIRST_SIZE
  private pixels = new Uint8Array(FIRST_SIZE * FIRST_SIZE * 4)
  private readonly places = new Map<string, AtlasPlace>()
  private readonly rows: Array<{ y: number; height: number; usedWidth: number }> = []

  private readonly padding: number

  /** `isSmooth`: smaller copies for what is far away. */
  constructor(
    private readonly maxSize = MAX_SIZE,
    isSmooth = true
  ) {
    this.padding = isSmooth ? SMOOTH_PADDING : SHARP_PADDING
    this.texture = new THREE.DataTexture(this.pixels, this.size, this.size)
    this.texture.magFilter = THREE.NearestFilter
    this.texture.minFilter = isSmooth ? THREE.LinearMipmapLinearFilter : THREE.NearestFilter
    this.texture.generateMipmaps = isSmooth
    this.textureChanged()
  }

  get(key: string): AtlasPlace | undefined {
    return this.places.get(key)
  }

  /** Nothing when it is full. */
  add(key: string, picture: Picture): AtlasPlace | undefined {
    const { padding } = this
    const width = picture.width + padding * 2
    const height = picture.height + padding * 2
    let corner = this.findRoom(width, height)
    while (!corner && this.size < this.maxSize) {
      this.grow()
      corner = this.findRoom(width, height)
    }
    if (!corner) return undefined
    this.write(picture, corner.x, corner.y)
    const place = { x: corner.x + padding, y: corner.y + padding, width: picture.width, height: picture.height }
    this.places.set(key, place)
    return place
  }

  clear(): void {
    this.places.clear()
    this.rows.length = 0
    this.pixels.fill(0)
    this.texture.needsUpdate = true
  }

  dispose(): void {
    this.texture.dispose()
  }

  private findRoom(width: number, height: number): { x: number; y: number } | undefined {
    if (width > this.size) return undefined
    // the row that fits best, but not one much too high: letters would fill the rows of skins
    let best: (typeof this.rows)[number] | undefined
    for (const row of this.rows) {
      if (row.height < height || row.height > height * 1.5 || row.usedWidth + width > this.size) continue
      if (!best || row.height < best.height) best = row
    }
    if (!best) {
      const last = this.rows.at(-1)
      const y = last ? last.y + last.height : 0
      if (y + height > this.size) return undefined
      best = { y, height, usedWidth: 0 }
      this.rows.push(best)
    }
    const x = best.usedWidth
    best.usedWidth += width
    return { x, y: best.y }
  }

  private grow(): void {
    const { size: oldSize, pixels: old } = this
    this.size = oldSize * 2
    this.pixels = new Uint8Array(this.size * this.size * 4)
    for (let y = 0; y < oldSize; y++) this.pixels.set(old.subarray(y * oldSize * 4, (y + 1) * oldSize * 4), y * this.size * 4)
    // a texture on the graphics card cannot change its size
    this.texture.dispose()
    this.texture.image = { data: this.pixels, width: this.size, height: this.size }
    this.textureChanged()
  }

  private textureChanged(): void {
    this.texture.repeat.set(1 / this.size, 1 / this.size)
    this.texture.needsUpdate = true
  }

  private write({ width, height, pixels }: Picture, left: number, top: number): void {
    const { padding } = this
    const clamp = (value: number, size: number) => Math.min(Math.max(value - padding, 0), size - 1)
    for (let y = 0; y < height + padding * 2; y++) {
      const row = clamp(y, height) * width
      for (let x = 0; x < width + padding * 2; x++) {
        const from = (row + clamp(x, width)) * 4
        const to = ((top + y) * this.size + left + x) * 4
        for (let channel = 0; channel < 4; channel++) this.pixels[to + channel] = pixels[from + channel]!
      }
    }
    this.texture.needsUpdate = true
  }
}
