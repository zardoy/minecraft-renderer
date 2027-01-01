/** Which smaller version of a block texture a pixel should read, see `AtlasMipmaps`. */

import { abs, clamp, dFdx, dFdy, dot, floatBitsToInt, int, max, texture, uint } from 'three/tsl'

import type { AtlasMipmaps } from '../atlasMipmaps'
import { ivec2n, node } from './tslCompat'

/**
 * 0 = the atlas itself. `texels`: position in the texture in texels. Has derivatives: call it before any branch or discard.
 *
 * The size of the pixel on the texture is long^0.75 * short^0.25 texels. Long alone (the direction with more texels per pixel) never
 * flickers, but blurs the ground, which is seen at a flat angle; short alone keeps it sharp and flickers. The level is log2 of that size,
 * rounded. This runs for every pixel, so there is no log2 in it: to the fourth power the size is long^2 * area, and the exponent of that
 * number is its log2. A Mali-G52 took 3 ms per frame with log2 and roots.
 */
export function mipmapLevel(texels: any, maxLevel: any): any {
  const dx = node(dFdx(texels)).toVar()
  const dy = node(dFdy(texels)).toVar()
  const longSquared = max(dot(dx, dx), dot(dy, dy))
  const area = abs(dx.x.mul(dy.y).sub(dx.y.mul(dy.x)))
  // * 4: half a level more, to round
  const exponent = node(floatBitsToInt(longSquared.mul(area).mul(4) as any))
    .shiftRight(uint(23))
    .sub(int(127))
  return node(clamp)(exponent.shiftRight(uint(2)), int(0), int(maxLevel)).toVar()
}

/** `texel`: of the atlas, `level`: 1 or more. Alpha 0 = no smaller versions; `SMALL_HOLE` / `SMALL_SOLID` = a texture with holes. */
export function loadMipmap(mipmaps: AtlasMipmaps, texel: any, level: any): any {
  const at = node(texel).toVar()
  const small = ivec2n(at.x.shiftRight(uint(level)), at.y.shiftRight(uint(level)))
  return node(texture(mipmaps.texture).load(small)).level(level.sub(int(1)))
}
