import { bannerPatterns } from './bannerPatterns'
import { type Images, cropped } from './images'
import type { Picture } from './pictureAtlas'
import { rgbOf } from './signText'

/** In the order of the numbers used before 1.20.5. */
const DYES: Array<[name: string, color: string]> = [
  ['white', '#f9fffe'],
  ['orange', '#f9801d'],
  ['magenta', '#c74ebd'],
  ['light_blue', '#3ab3da'],
  ['yellow', '#fed83d'],
  ['lime', '#80c71f'],
  ['pink', '#f38baa'],
  ['gray', '#474f52'],
  ['light_gray', '#9d9d97'],
  ['cyan', '#169c9c'],
  ['purple', '#8932b8'],
  ['blue', '#3c44aa'],
  ['brown', '#835432'],
  ['green', '#5e7c16'],
  ['red', '#b02e26'],
  ['black', '#1d1d21']
]

/** Names before 1.20.5. */
const SHORT_NAMES: Record<string, string> = {
  b: 'base',
  bl: 'square_bottom_left',
  br: 'square_bottom_right',
  tl: 'square_top_left',
  tr: 'square_top_right',
  bs: 'stripe_bottom',
  ts: 'stripe_top',
  ls: 'stripe_left',
  rs: 'stripe_right',
  cs: 'stripe_center',
  ms: 'stripe_middle',
  drs: 'stripe_downright',
  dls: 'stripe_downleft',
  ss: 'small_stripes',
  cr: 'cross',
  sc: 'straight_cross',
  bt: 'triangle_bottom',
  tt: 'triangle_top',
  bts: 'triangles_bottom',
  tts: 'triangles_top',
  ld: 'diagonal_left',
  rd: 'diagonal_right',
  lud: 'diagonal_up_left',
  rud: 'diagonal_up_right',
  mc: 'circle',
  mr: 'rhombus',
  vh: 'half_vertical',
  hh: 'half_horizontal',
  vhr: 'half_vertical_right',
  hhb: 'half_horizontal_bottom',
  bo: 'border',
  cbo: 'curly_border',
  gra: 'gradient',
  gru: 'gradient_up',
  bri: 'bricks',
  glb: 'globe',
  cre: 'creeper',
  sku: 'skull',
  flo: 'flower',
  moj: 'mojang',
  pig: 'piglin'
}

const CLOTH_WIDTH = 20
const CLOTH_HEIGHT = 40

export type BannerLayer = { pattern: string; url: string; color: string }

/** What is on the cloth, from the (simplified) block data. The cloth itself is part of the section's mesh: nothing for a plain one. */
export function bannerLayers(data: any): BannerLayer[] {
  const layers: BannerLayer[] = []
  for (const { Pattern, Color, pattern, color } of data.patterns ?? data.Patterns ?? []) {
    const name = pattern === undefined ? SHORT_NAMES[Pattern] : String(pattern).replace('minecraft:', '')
    const url = name && bannerPatterns[name]
    const dye = pattern === undefined ? DYES[Color ?? 0] : DYES.find(([dyeName]) => dyeName === color)
    if (url && dye) layers.push({ pattern: name, url, color: dye[1] })
  }
  return layers
}

/** The front of the cloth in a pattern's picture. */
const clothOf = (image: Picture) => {
  const scale = image.width / 64
  return cropped(image, scale, scale, CLOTH_WIDTH * scale, CLOTH_HEIGHT * scale)
}

/** All layers in one picture, `isLoading` until their pictures are there. */
export function drawCloth(layers: BannerLayer[], images: Images): { picture?: Picture; isLoading: boolean } {
  const masks = layers.map(({ url, color }) => ({ ...images.get(url, clothOf), color: rgbOf(color) }))
  if (masks.some(({ isLoading }) => isLoading)) return { isLoading: true }
  const pixels = new Uint8ClampedArray(CLOTH_WIDTH * CLOTH_HEIGHT * 4)
  for (const { picture, color } of masks) {
    if (!picture) continue
    for (let i = 0; i < pixels.length; i += 4) {
      const over = picture.pixels[i + 3]! / 255
      const under = (pixels[i + 3]! / 255) * (1 - over)
      const alpha = over + under
      if (over === 0) continue
      for (let channel = 0; channel < 3; channel++) {
        pixels[i + channel] = (picture.pixels[i + channel]! * color[channel]! * over + pixels[i + channel]! * under) / alpha
      }
      pixels[i + 3] = alpha * 255
    }
  }
  return { picture: { width: CLOTH_WIDTH, height: CLOTH_HEIGHT, pixels }, isLoading: false }
}
