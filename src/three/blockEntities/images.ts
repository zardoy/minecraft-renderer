import { createCanvas, loadImageFromUrl } from '../../lib/utils'
import type { Picture } from './pictureAtlas'

const pixelsOf = (image: ImageBitmap): Picture => {
  const context = createCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D
  context.drawImage(image, 0, 0)
  return { width: image.width, height: image.height, pixels: context.getImageData(0, 0, image.width, image.height).data }
}

export const cropped = (image: Picture, x: number, y: number, width: number, height: number): Picture => {
  const pixels = new Uint8Array(width * height * 4)
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * image.width + x) * 4
    pixels.set(image.pixels.subarray(start, start + width * 4), row * width * 4)
  }
  return { width, height, pixels }
}

/** Pictures by url, loaded when somebody asks for them. */
export class Images {
  /** Nothing in it: could not be loaded. */
  private readonly images = new Map<string, { picture?: Picture; isLoading: boolean }>()

  /** `keep`: the part that is needed of it, asked once. */
  constructor(private readonly onLoaded: () => void) {}

  get(url: string, keep: (image: Picture) => Picture): { picture?: Picture; isLoading: boolean } {
    const known = this.images.get(url)
    if (known) return known
    const entry: { picture?: Picture; isLoading: boolean } = { isLoading: true }
    this.images.set(url, entry)
    loadImageFromUrl(url)
      .then(image => {
        entry.picture = keep(pixelsOf(image))
        image.close()
      })
      .catch(err => console.error('[renderer] could not load a picture of a head or banner:', err))
      .finally(() => {
        entry.isLoading = false
        if (this.images.get(url) === entry) this.onLoaded()
      })
    return entry
  }

  clear(): void {
    this.images.clear()
  }
}
