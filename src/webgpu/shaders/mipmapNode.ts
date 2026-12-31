/** Which smaller version of a block texture a pixel should read, see `AtlasMipmaps`. */

import { abs, dFdx, dFdy, dot, float, floor, int, log2, max, min, sqrt, texture, uint } from 'three/tsl'

import type { AtlasMipmaps } from '../atlasMipmaps'
import { ivec2n, node } from './tslCompat'

/**
 * How much the direction with more texels per pixel decides, against the other one. 1 never flickers, but blurs the ground, which is
 * seen at a flat angle; 0 keeps it sharp and flickers.
 */
const LONG_SIDE = 0.75

/** 0 = the atlas itself. `texels`: position in the texture in texels. Has derivatives: call it before any branch or discard. */
export function mipmapLevel(texels: any, maxLevel: any): any {
  const dx = node(dFdx(texels)).toVar()
  const dy = node(dFdy(texels)).toVar()
  const long = node(sqrt(max(dot(dx, dx), dot(dy, dy)))).toVar()
  // area of the pixel on the texture / its long side
  const short = abs(dx.x.mul(dy.y).sub(dx.y.mul(dy.x))).div(max(long, 1e-6))
  const level = log2(max(long, 1e-6))
    .mul(LONG_SIDE)
    .add(log2(max(short, 1e-6)).mul(1 - LONG_SIDE))
  return int(min(max(floor(level.add(0.5)), float(0)), maxLevel)).toVar()
}

/** `texel`: of the atlas, `level`: 1 or more. Alpha 0 = no smaller versions; `SMALL_HOLE` / `SMALL_SOLID` = a texture with holes. */
export function loadMipmap(mipmaps: AtlasMipmaps, texel: any, level: any): any {
  const at = node(texel).toVar()
  const small = ivec2n(at.x.shiftRight(uint(level)), at.y.shiftRight(uint(level)))
  return node(texture(mipmaps.texture).load(small)).level(level.sub(int(1)))
}
