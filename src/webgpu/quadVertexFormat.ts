/**
 * Vertex format of the quad streams (`GlobalLegacyBufferGPU`): 16 bytes, one uvec4 fetch per vertex.
 *
 *   x  px[0..19]  py[0..11] << 20
 *   y  py[12..19]  pz << 8  light[8..11] << 28
 *   z  r | g << 8 | b << 16 | light[0..7] << 24
 *   w  u | v << 16
 *
 * - position, relative to the section centre: 20 bits per axis over -16..16, so 1/32768 of a block.
 *   Finer than the 0.0001 liquids are inset by to keep them off their neighbours' faces.
 * - light: 6 bits sky, 6 bits block, in 1/60: smooth light averages four levels of 1/15, which this
 *   holds exactly.
 * - colour: tint x side shading x AO, 8 bits over 0..1.25 (the high-contrast theme goes above 1).
 * - uv: 16 bits in 1/32768, exact for texel corners of power-of-two atlases. The surface of water has its depth there and only one bit
 *   for each axis, its texture is always the whole tile: see `packWaterCorner`.
 */

import { float, uint, vec2, vec3 } from 'three/tsl'
import { WATER_DEPTH_SCALE } from '../mesher-shared/shared'
import type { LegacySectionGeometry } from './globalLegacyBufferGPU'

export const VERTEX_WORDS = 4

const POSITION_RANGE = 16
const POSITION_SCALE = 32_768
const POSITION_MAX = 0xf_ff_ff
const LIGHT_SCALE = 60
export const COLOR_RANGE = 1.25
const COLOR_SCALE = 255 / COLOR_RANGE
const UV_SCALE = 32_768

/** Rounds to an integer in 0..max; NaN gives 0. */
const quantize = (value: number, scale: number, max: number): number => {
  const q = value * scale + 0.5
  return q > 0 ? (q < max ? q | 0 : max) : 0
}

/** Writes `count` vertices of `geo` to `out`, the first at vertex `at`. */
export function packVertices(geo: LegacySectionGeometry, count: number, out: Uint32Array, at: number): void {
  const { positions, colors, skyLights, blockLights, uvs } = geo
  for (let v = 0; v < count; v++) {
    const s = v * 3
    const px = quantize(positions[s]! + POSITION_RANGE, POSITION_SCALE, POSITION_MAX)
    const py = quantize(positions[s + 1]! + POSITION_RANGE, POSITION_SCALE, POSITION_MAX)
    const pz = quantize(positions[s + 2]! + POSITION_RANGE, POSITION_SCALE, POSITION_MAX)
    const light = quantize(skyLights[v] ?? 1, LIGHT_SCALE, LIGHT_SCALE) | (quantize(blockLights[v] ?? 0, LIGHT_SCALE, LIGHT_SCALE) << 6)
    const d = (at + v) * VERTEX_WORDS
    out[d] = px | ((py & 0xf_ff) << 20)
    out[d + 1] = (py >>> 12) | (pz << 8) | ((light >>> 8) << 28)
    out[d + 2] =
      quantize(colors[s] ?? 1, COLOR_SCALE, 255) |
      (quantize(colors[s + 1] ?? 1, COLOR_SCALE, 255) << 8) |
      (quantize(colors[s + 2] ?? 1, COLOR_SCALE, 255) << 16) |
      ((light & 0xff) << 24)
    out[d + 3] = quantize(uvs[v * 2]!, UV_SCALE, 0xff_ff) | (quantize(uvs[v * 2 + 1]!, UV_SCALE, 0xff_ff) << 16)
  }
}

export type UnpackedVertex = { position: [number, number, number]; color: [number, number, number]; sky: number; block: number; uv: [number, number] }

/** CPU mirror of `unpackVertexTsl`, for tests and debugging. */
export function unpackVertex(words: ArrayLike<number>, vertex: number): UnpackedVertex {
  const [x, y, z, w] = [0, 1, 2, 3].map(i => words[vertex * VERTEX_WORDS + i]!) as [number, number, number, number]
  const position = (q: number) => q / POSITION_SCALE - POSITION_RANGE
  const light = (z >>> 24) | ((y >>> 28) << 8)
  return {
    position: [position(x & POSITION_MAX), position((x >>> 20) | ((y & 0xff) << 12)), position((y >>> 8) & POSITION_MAX)],
    color: [(z & 0xff) / COLOR_SCALE, ((z >>> 8) & 0xff) / COLOR_SCALE, ((z >>> 16) & 0xff) / COLOR_SCALE],
    sky: (light & 63) / LIGHT_SCALE,
    block: (light >>> 6) / LIGHT_SCALE,
    uv: [(w & 0xff_ff) / UV_SCALE, (w >>> 16) / UV_SCALE]
  }
}

/** What the fourth word is for a corner of the surface of water. `depth`: 1..255, `farU`, `farV`: at which end of the texture. */
export const packWaterCorner = (depth: number, farU: boolean, farV: boolean): number => depth | (farU ? 1 << 8 : 0) | (farV ? 1 << 9 : 0)

/** `tile`: place and size of the texture in the atlas. */
export const unpackWaterCornerTsl = (word: any, tile: any) => ({
  depth: float(word.bitAnd(uint(0xff))).div(WATER_DEPTH_SCALE),
  uv: tile.xy.add(tile.zw.mul(vec2(float(word.shiftRight(uint(8)).bitAnd(uint(1))), float(word.shiftRight(uint(9)).bitAnd(uint(1))))))
})

/** Decodes a fetched uvec4 in a vertex shader. */
export function unpackVertexTsl(words: any) {
  const position = (q: any) => float(q).div(POSITION_SCALE).sub(POSITION_RANGE)
  const light = words.z
    .shiftRight(uint(24))
    .bitOr(words.y.shiftRight(uint(28)).shiftLeft(uint(8)))
    .toVar()
  const byte = (shift: number) => float(words.z.shiftRight(uint(shift)).bitAnd(uint(0xff))).div(COLOR_SCALE)
  return {
    position: vec3(
      position(words.x.bitAnd(uint(POSITION_MAX))),
      position(words.x.shiftRight(uint(20)).bitOr(words.y.bitAnd(uint(0xff)).shiftLeft(uint(12)))),
      position(words.y.shiftRight(uint(8)).bitAnd(uint(POSITION_MAX)))
    ),
    color: vec3(byte(0), byte(8), byte(16)),
    sky: float(light.bitAnd(uint(63))).div(LIGHT_SCALE),
    block: float(light.shiftRight(uint(6))).div(LIGHT_SCALE),
    uvWord: words.w,
    uv: vec2(float(words.w.bitAnd(uint(0xff_ff))), float(words.w.shiftRight(uint(16)))).div(UV_SCALE)
  }
}
