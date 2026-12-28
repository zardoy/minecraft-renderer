/**
 * Which atlas tiles have holes, and the split of a section's cube faces by it: faces without holes are drawn by a
 * shader that never discards (see `CubeBlockMaterialOptions.cutout`).
 */

import { WORD2 } from '../mesher-shared/shaderCubeFormat'
import { WORDS_PER_FACE } from './globalBlockBufferGPU'

const TILE = 16
const TEX_INDEX_MASK = (1 << WORD2.TEX_INDEX_BITS) - 1
/** Alpha the cutout shader discards below (0.01 of 255). */
const MIN_ALPHA = 3

/** 1 for every tile with a texel the cutout shader would discard. `rgba` is the whole atlas, `width` pixels wide. */
export function findCutoutTiles(rgba: ArrayLike<number>, width: number, height: number): Uint8Array {
  const tilesPerRow = Math.floor(width / TILE)
  const rows = Math.floor(height / TILE)
  const tiles = new Uint8Array(TEX_INDEX_MASK + 1)
  for (let y = 0; y < rows * TILE; y++) {
    const row = Math.floor(y / TILE) * tilesPerRow
    for (let x = 0; x < tilesPerRow * TILE; x++) {
      if (rgba[(y * width + x) * 4 + 3]! < MIN_ALPHA) tiles[row + (x >> 4)] = 1
    }
  }
  return tiles
}

/** Reads the atlas back once. Without a 2D canvas every tile counts as cutout: right picture, slower. */
export function cutoutTilesOfAtlas(atlas: ImageBitmap): Uint8Array {
  const context = new OffscreenCanvas(atlas.width, atlas.height).getContext('2d', { willReadFrequently: true })
  if (!context) return new Uint8Array(TEX_INDEX_MASK + 1).fill(1)
  context.drawImage(atlas, 0, 0)
  return findCutoutTiles(context.getImageData(0, 0, atlas.width, atlas.height).data, atlas.width, atlas.height)
}

export type SplitFaces = { opaque: Uint32Array; opaqueCount: number; cutout: Uint32Array; cutoutCount: number }

/** Reused between sections; `GlobalBlockBufferGPU.addSection` copies out of it. */
let opaqueScratch = new Uint32Array(0)
let cutoutScratch = new Uint32Array(0)

/** Splits interleaved face words by their tile, keeping the order. The result is valid until the next call. */
export function splitCutoutFaces(words: Uint32Array, count: number, cutoutTiles: Uint8Array): SplitFaces {
  let cutoutCount = 0
  for (let f = 0; f < count; f++) cutoutCount += cutoutTiles[words[f * WORDS_PER_FACE + 2]! & TEX_INDEX_MASK]!
  if (cutoutCount === 0) return { opaque: words, opaqueCount: count, cutout: cutoutScratch, cutoutCount: 0 }
  if (cutoutCount === count) return { opaque: opaqueScratch, opaqueCount: 0, cutout: words, cutoutCount: count }

  if (opaqueScratch.length < words.length) opaqueScratch = new Uint32Array(words.length)
  if (cutoutScratch.length < words.length) cutoutScratch = new Uint32Array(words.length)
  let o = 0
  let c = 0
  for (let f = 0; f < count; f++) {
    const src = f * WORDS_PER_FACE
    const cutout = cutoutTiles[words[src + 2]! & TEX_INDEX_MASK] === 1
    const out = cutout ? cutoutScratch : opaqueScratch
    let d = cutout ? c : o
    for (let w = 0; w < WORDS_PER_FACE; w++) out[d++] = words[src + w]!
    if (cutout) c = d
    else o = d
  }
  return { opaque: opaqueScratch, opaqueCount: count - cutoutCount, cutout: cutoutScratch, cutoutCount }
}
