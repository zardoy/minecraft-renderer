import { createCanvas } from '../../lib/utils'
import { cropped, type Images } from './images'
import { letterPlaces } from './letterSheets'
import type { AtlasPlace, Picture, PictureAtlas } from './pictureAtlas'

/** One letter, in pixels of the font: capital letters are 7 high. Up from the line the text stands on. */
export type Letter = {
  /** Not there for a space. */
  place?: AtlasPlace
  left: number
  top: number
  width: number
  height: number
  /** To the start of the next letter. */
  advance: number
  /** An emoji: it has its own colours. */
  isColored: boolean
}

/** Pixels of the atlas per pixel of the font. The game's letters need 1, those it has no picture of (Chinese) come from fonts with fine lines. */
const SCALE = 4
const PIXELS_PER_EM = 10
const FONT = `${PIXELS_PER_EM * SCALE}px mojangles, sans-serif`
/** Room around the letter for its soft edge when it is drawn small. */
const MARGIN = SCALE
const MAX_WIDTH = 480
const SPACE_WIDTH = 4

/** Scripts where the letters next to each other do not change a letter. */
const SINGLE = '[\\u0020-\\u02ff\\u0370-\\u058f\\u10a0-\\u10ff\\u1e00-\\u200a\\u2010-\\u2bff\\u3000-\\u30ff\\u3400-\\u9fff\\uac00-\\ud7af\\uff00-\\uffef]'
const PIECES = new RegExp(`${SINGLE}(?![\\p{M}\\u200d\\ufe0f])|${SINGLE}?(?:(?!${SINGLE}).)+|.`, 'gsu')
const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/

/** What gets a picture of its own: single letters, or whole words where the letters are joined. */
export const splitLetters = (text: string): string[] => (RIGHT_TO_LEFT.test(text) ? [text] : (text.match(PIECES) ?? []))

const whole = (image: Picture) => image

type Drawn = Letter & { picture?: Picture }
const SPACE: Drawn = { left: 0, top: 0, width: 0, height: 0, advance: SPACE_WIDTH, isColored: false }

/** Every letter is drawn once and used by all texts. */
export class Letters {
  private readonly letters = new Map<string, Letter>()
  /** There was no room for a letter. */
  isFull = false
  /** The picture of a letter is not loaded yet. */
  isWaiting = false
  private context?: OffscreenCanvasRenderingContext2D

  constructor(
    private readonly atlas: PictureAtlas,
    private readonly images: Images
  ) {}

  /** Nothing when the atlas is full, or its picture is still loading. */
  get(text: string): Letter | undefined {
    const known = this.letters.get(text)
    if (known) return known
    const drawn = text === ' ' ? SPACE : (this.fromSheet(text) ?? this.draw(text))
    if (drawn === 'loading') {
      this.isWaiting = true
      return undefined
    }
    const { picture, ...letter } = drawn
    if (picture) {
      const place = this.atlas.add(`letter ${text}`, picture)
      if (!place) {
        this.isFull = true
        return undefined
      }
      ;(letter as Letter).place = place
    }
    this.letters.set(text, letter)
    return letter
  }

  /** The atlas was emptied. */
  clear(): void {
    this.letters.clear()
    this.isFull = false
  }

  /** From the pictures of the game. */
  private fromSheet(text: string): Drawn | 'loading' | undefined {
    const place = letterPlaces.get(text)
    if (!place) return undefined
    const { sheet, x, y } = place
    const { picture: image, isLoading } = this.images.get(sheet.url, whole)
    if (isLoading) return 'loading'
    if (!image) return undefined
    const cell = cropped(image, x, y, sheet.cellWidth, sheet.cellHeight)
    let columns = 0
    for (let i = 0; i < cell.width * cell.height; i++) if (cell.pixels[i * 4 + 3]! > 0) columns = Math.max(columns, (i % cell.width) + 1)
    if (columns === 0) return undefined

    const width = columns * SCALE + MARGIN * 2
    const height = cell.height * SCALE + MARGIN * 2
    const pixels = new Uint8Array(width * height * 4).fill(255)
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const fromX = Math.floor((column - MARGIN) / SCALE)
        const fromY = Math.floor((row - MARGIN) / SCALE)
        const isInside = fromX >= 0 && fromX < columns && fromY >= 0 && fromY < cell.height
        pixels[(row * width + column) * 4 + 3] = isInside ? cell.pixels[(fromY * cell.width + fromX) * 4 + 3]! : 0
      }
    }
    return {
      left: -MARGIN / SCALE,
      top: sheet.ascent + MARGIN / SCALE,
      width: width / SCALE,
      height: height / SCALE,
      advance: columns + 1,
      isColored: false,
      picture: { width, height, pixels }
    }
  }

  private draw(text: string): Drawn {
    this.context ??= createCanvas(MAX_WIDTH + MARGIN * 2, PIXELS_PER_EM * SCALE * 2).getContext('2d', {
      willReadFrequently: true
    }) as OffscreenCanvasRenderingContext2D
    const { context } = this
    context.font = FONT
    const size = context.measureText(text)
    const left = Math.floor(-size.actualBoundingBoxLeft) - MARGIN
    const top = Math.ceil(size.actualBoundingBoxAscent) + MARGIN
    const width = Math.min(Math.ceil(size.actualBoundingBoxRight) + MARGIN - left, context.canvas.width)
    const height = Math.min(Math.ceil(size.actualBoundingBoxDescent) + MARGIN + top, context.canvas.height)
    const letter = { left: left / SCALE, top: top / SCALE, width: width / SCALE, height: height / SCALE, advance: size.width / SCALE, isColored: false }
    if (!text.trim() || !(width > MARGIN * 2) || !(height > MARGIN * 2)) return letter

    context.clearRect(0, 0, context.canvas.width, context.canvas.height)
    context.fillStyle = '#fff'
    context.fillText(text, -left, top)
    const pixels = context.getImageData(0, 0, width, height).data
    for (let i = 0; i < pixels.length && !letter.isColored; i += 4) {
      // (nearly transparent ones are not exact)
      letter.isColored = pixels[i + 3]! > 128 && Math.min(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) < 240
    }
    // White also where it is transparent: the edge of a letter that is drawn small is a mix of both.
    if (!letter.isColored) for (let i = 0; i < pixels.length; i++) if (i % 4 !== 3) pixels[i] = 255
    return { ...letter, picture: { width, height, pixels } }
  }
}
