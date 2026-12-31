import { describe, expect, it } from 'vitest'
import {
  GlobalLegacyBufferGPU,
  VERTS_PER_QUAD,
  DRAW_VERTS_PER_QUAD,
  SECTION_INDEX_MASK,
  SECTION_INDEX_SHIFT,
  SWAY_LEVEL_SHIFT,
  WATER_CORNER,
  quadCornerPermutation,
  type LegacySectionGeometry
} from '../globalLegacyBufferGPU'
import { tagFoliageUv } from '../../mesher-shared/foliageSway'
import { VERTEX_WORDS, unpackVertex } from '../quadVertexFormat'
import { SECTION_META_STRIDE } from '../globalBlockBufferGPU'
import { createFakeGpu } from './fakeGpu'

/** Standard two-triangle quad winding, matching the WebGL quadIndexTemplate. */
const QUAD_TEMPLATE = [0, 1, 2, 2, 1, 3]
/** Same quad split along the other diagonal (AO flip). */
const FLIPPED_TEMPLATE = [0, 3, 2, 0, 1, 3]
/** The shared index pattern every quad is drawn with (see cullCompute.createChunkIndex). */
const DRAW_PATTERN = [0, 1, 2, 2, 1, 3]

function geometry(quadCount: number, seed = 1, template = QUAD_TEMPLATE): LegacySectionGeometry {
  const verts = quadCount * VERTS_PER_QUAD
  const positions = new Float32Array(verts * 3)
  const colors = new Float32Array(verts * 3)
  const uvs = new Float32Array(verts * 2)
  const skyLights = new Float32Array(verts)
  const blockLights = new Float32Array(verts)
  const indices = new Uint32Array(quadCount * DRAW_VERTS_PER_QUAD)

  for (let v = 0; v < verts; v++) {
    positions[v * 3] = seed + (v % 8) / 16
    positions[v * 3 + 1] = -(v % 9)
    positions[v * 3 + 2] = (v % 9) - 0.0001
    colors[v * 3] = v / 255
    colors[v * 3 + 1] = 0.5
    colors[v * 3 + 2] = 1.13
    uvs[v * 2] = (v % 64) / 64
    uvs[v * 2 + 1] = seed / 16
    skyLights[v] = 15 / 15
    blockLights[v] = (v % 16) / 15
  }
  for (let q = 0; q < quadCount; q++) {
    for (const [i, corner] of template.entries()) indices[q * DRAW_VERTS_PER_QUAD + i] = q * VERTS_PER_QUAD + corner
  }
  return { positions, colors, uvs, skyLights, blockLights, indices }
}

const gpu = createFakeGpu()
const quadMetaOf = (b: GlobalLegacyBufferGPU) => gpu.read(b.quadMeta)
const metaOf = (b: GlobalLegacyBufferGPU) => b.sectionMeta.array as Int32Array
const verticesOf = (b: GlobalLegacyBufferGPU) => gpu.read(b.vertices)

/** Mirrors the vertex shader: corner of draw-pattern slot s = (packed >> 2s) & 3. */
const cornerOf = (packed: number, slot: number) => (packed >>> (slot * 2)) & 0x3
const unpackSectionIndex = (packed: number) => (packed >>> SECTION_INDEX_SHIFT) & SECTION_INDEX_MASK

/** Triangles as drawn, each rotated to start at its smallest corner (keeps the winding). */
function canonicalTriangles(indices: number[]): string[] {
  const triangles: string[] = []
  for (let t = 0; t < indices.length; t += 3) {
    const tri = indices.slice(t, t + 3)
    const start = tri.indexOf(Math.min(...tri))
    triangles.push([0, 1, 2].map(i => tri[(start + i) % 3]).join(','))
  }
  return triangles.sort()
}

const drawnTriangles = (packed: number) => canonicalTriangles(DRAW_PATTERN.map(slot => cornerOf(packed, slot)))

describe('quadCornerPermutation', () => {
  it('draws the mesher triangles for the standard template', () => {
    const packed = quadCornerPermutation(QUAD_TEMPLATE, 0, 0)
    expect(drawnTriangles(packed)).toEqual(canonicalTriangles(QUAD_TEMPLATE))
  })

  it('draws the mesher triangles for the flipped diagonal, same winding', () => {
    const packed = quadCornerPermutation(FLIPPED_TEMPLATE, 0, 0)
    expect(drawnTriangles(packed)).toEqual(canonicalTriangles(FLIPPED_TEMPLATE))
  })

  it('reads templates relative to the quad vertex base', () => {
    const indices = FLIPPED_TEMPLATE.map(c => c + 40)
    expect(drawnTriangles(quadCornerPermutation(indices, 0, 40))).toEqual(canonicalTriangles(FLIPPED_TEMPLATE))
  })

  it('falls back to the identity order for a degenerate template', () => {
    const packed = quadCornerPermutation([0, 0, 0, 0, 0, 0], 0, 0)
    expect([0, 1, 2, 3].map(s => cornerOf(packed, s))).toEqual([0, 1, 2, 3])
  })
})

describe('GlobalLegacyBufferGPU', () => {
  it('packs each quad its own corner permutation', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    const geo = geometry(2)
    geo.indices.set(
      FLIPPED_TEMPLATE.map(c => c + VERTS_PER_QUAD),
      DRAW_VERTS_PER_QUAD
    )
    expect(buffer.addSection('a', geo, 0, 0, 0)).toBe(true)

    expect(drawnTriangles(quadMetaOf(buffer)[0]!)).toEqual(canonicalTriangles(QUAD_TEMPLATE))
    expect(drawnTriangles(quadMetaOf(buffer)[1]!)).toEqual(canonicalTriangles(FLIPPED_TEMPLATE))
  })

  it('packs the section index next to the permutation and resolves the section origin', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(1), 1, 2, 3)
    buffer.addSection('b', geometry(1, 2), -7, 2, 19)

    const packed = quadMetaOf(buffer)[1]!
    const index = unpackSectionIndex(packed)
    expect(index).toBe(1)
    expect(drawnTriangles(packed)).toEqual(canonicalTriangles(QUAD_TEMPLATE))
    const o = index * SECTION_META_STRIDE
    expect([...metaOf(buffer).slice(o, o + 3)]).toEqual([-7, 2, 19])
  })

  it('keeps the depth of water and what moves with the waves, glass after it stays as it is', () => {
    const waterTile = { u: 0.25, v: 0.5, su: 0.125, sv: 0.125 }
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64, waterTile })
    const geo = geometry(3)
    // the surface, one corner under falling water; a side with its upper corners at the surface; glass
    const heights = [2.8888, 2.8888, 2.9999, 2.8888, /**/ 2.8888, 2.0001, 2.8888, 2.0001, /**/ 2.5, 2.5, 2.5, 2.5]
    for (const [corner, height] of heights.entries()) {
      geo.positions[corner * 3 + 1] = height
      geo.uvs.set([waterTile.u + (corner & 1) * waterTile.su, waterTile.v + ((corner >> 1) & 1) * waterTile.sv], corner * 2)
    }
    geo.waterDepths = Uint8Array.of(15, 30, 255, 1, 0, 0, 0, 0)
    buffer.addSection('a', geo, 0, 0, 0)

    const { moves, surface, stillSurface } = WATER_CORNER
    const marksOf = (quad: number) => [0, 1, 2, 3].map(corner => (quadMetaOf(buffer)[quad]! >>> (SWAY_LEVEL_SHIFT + corner * 2)) & 3)
    expect([0, 1, 2].map(marksOf)).toEqual([
      [surface, surface, stillSurface, surface],
      [moves, 0, moves, 0],
      [0, 0, 0, 0]
    ])
    const words = [0, 1, 2, 3].map(corner => verticesOf(buffer)[corner * VERTEX_WORDS + 3]!)
    expect(words.map(word => [word & 0xff, (word >>> 8) & 1, word >>> 9])).toEqual([
      [15, 0, 0],
      [30, 1, 0],
      [255, 0, 1],
      [1, 1, 1]
    ])
    for (const corner of [4, 7, 8, 11]) {
      const { uv } = unpackVertex(verticesOf(buffer), corner)
      expect(uv).toEqual([geo.uvs[corner * 2], geo.uvs[corner * 2 + 1]])
    }
  })

  it('keeps how far each corner of a plant sways, next to the permutation and the section index', () => {
    const swayAtlas = { width: 1024, height: 512 }
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64, swayAtlas })
    buffer.addSection('pad', geometry(1), 0, 0, 0)
    const geo = geometry(1)
    const levels = [0, 1, 2, 1]
    for (const [corner, level] of levels.entries()) {
      // a 16 px tile somewhere in the atlas, corners as the mesher writes them
      const [u, v] = tagFoliageUv(corner & 1, corner >> 1, level)
      geo.uvs[corner * 2] = (48 + u * 16) / swayAtlas.width
      geo.uvs[corner * 2 + 1] = (32 + v * 16) / swayAtlas.height
    }
    buffer.addSection('a', geo, 4, 5, 6)

    const packed = quadMetaOf(buffer)[1]!
    expect([0, 1, 2, 3].map(corner => (packed >>> (SWAY_LEVEL_SHIFT + corner * 2)) & 3)).toEqual(levels)
    expect(unpackSectionIndex(packed)).toBe(1)
    expect(drawnTriangles(packed)).toEqual(canonicalTriangles(QUAD_TEMPLATE))
  })

  it('nothing sways in a stream without the atlas size (water, glass)', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    const geo = geometry(1)
    geo.uvs.fill((32 + 16 / 2048) / 512)
    buffer.addSection('a', geo, 0, 0, 0)
    expect((quadMetaOf(buffer)[0]! >>> SWAY_LEVEL_SHIFT) & 0xff).toBe(0)
  })

  it('packs vertices to 16 bytes without visible loss', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    const geo = geometry(12, 3)
    // smooth light: the average of four levels
    for (let v = 0; v < geo.skyLights.length; v++) geo.skyLights[v] = v / 60
    buffer.addSection('pad', geometry(2), 0, 0, 0)
    buffer.addSection('a', geo, 0, 0, 0)
    for (let v = 0; v < geo.skyLights.length; v++) {
      const vertex = unpackVertex(verticesOf(buffer), 2 * VERTS_PER_QUAD + v)
      for (let i = 0; i < 3; i++) {
        expect(Math.abs(vertex.position[i]! - geo.positions[v * 3 + i]!)).toBeLessThan(1 / 60_000)
        expect(Math.abs(vertex.color[i]! - geo.colors[v * 3 + i]!)).toBeLessThan(0.0025)
      }
      expect(vertex.sky).toBeCloseTo(geo.skyLights[v]!, 6)
      expect(vertex.block).toBeCloseTo(geo.blockLights[v]!, 6)
      // texel corners are exact: nothing bleeds in from the next tile
      expect(vertex.uv).toEqual([geo.uvs[v * 2], geo.uvs[v * 2 + 1]])
    }
    // the inset that keeps a liquid off its neighbour's face survives
    const top = unpackVertex(verticesOf(buffer), 2 * VERTS_PER_QUAD + 8).position[2]
    expect(top).toBeLessThan(8)
    expect(top).toBeGreaterThan(7.9998)
  })

  it('rejects non-quad topology instead of corrupting the buffer', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    const geo = geometry(1)
    geo.indices = new Uint32Array([0, 1, 2])
    expect(buffer.addSection('a', geo, 0, 0, 0)).toBe(false)
    expect(buffer.sectionCount).toBe(0)
  })

  it('publishes quad ranges for the cull pass', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(4), 0, 0, 0)
    buffer.addSection('b', geometry(2), 0, 0, 0)
    const meta = metaOf(buffer)
    expect([meta[3], meta[4]]).toEqual([0, 4])
    expect([meta[SECTION_META_STRIDE + 3], meta[SECTION_META_STRIDE + 4]]).toEqual([4, 2])
    expect(buffer.sectionDispatchCount).toBe(2)
  })

  it('zeroes the section record on removal so the cull pass skips it', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(4), 5, 6, 7)
    buffer.removeSection('a')
    expect(metaOf(buffer)[4]).toBe(0)
    expect(buffer.sectionCount).toBe(0)
  })

  it('reuses a freed range for a later same-size section', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(4), 0, 0, 0)
    buffer.addSection('b', geometry(4), 0, 0, 0)
    buffer.removeSection('a')
    buffer.addSection('c', geometry(4), 0, 0, 0)
    expect(buffer.usedQuads).toBe(8)
    // c took a's record slot and range
    expect(metaOf(buffer)[3]).toBe(0)
    expect(metaOf(buffer)[4]).toBe(4)
  })

  it('grows when full, keeps the contents and bumps the generation', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 4 })
    buffer.addSection('a', geometry(4, 1), 0, 0, 0)
    const generation = buffer.generation
    const before = [...verticesOf(buffer).slice(0, 16 * VERTEX_WORDS)]
    expect(before.some(Boolean)).toBe(true)
    expect(buffer.addSection('b', geometry(4, 2), 0, 0, 0)).toBe(true)
    expect(buffer.generation).toBe(generation + 1)
    expect(buffer.capacity).toBeGreaterThanOrEqual(8)
    expect([...verticesOf(buffer).slice(0, 16 * VERTEX_WORDS)]).toEqual(before)
  })

  it('refuses to grow past the capacity ceiling', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 4, maxCapacityQuads: 6 })
    expect(buffer.addSection('a', geometry(4), 0, 0, 0)).toBe(true)
    expect(buffer.addSection('b', geometry(4), 0, 0, 0)).toBe(false)
    expect(buffer.sectionCount).toBe(1)
  })

  it('overwrites in place when re-added at the same size', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(2, 1), 0, 0, 0)
    buffer.addSection('a', geometry(2, 9), 0, 0, 0)
    expect(buffer.usedQuads).toBe(2)
    expect(unpackVertex(verticesOf(buffer), 0).position[0]).toBe(9)
  })

  it('clear() drops every section and zeroes the records', () => {
    const buffer = new GlobalLegacyBufferGPU(gpu.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(2), 1, 2, 3)
    buffer.addSection('b', geometry(2), 4, 5, 6)
    buffer.clear()
    expect(buffer.sectionCount).toBe(0)
    expect(buffer.usedQuads).toBe(0)
    expect([...metaOf(buffer).slice(0, SECTION_META_STRIDE * 2)].every(v => v === 0)).toBe(true)
  })

  it('writes only the added quads', () => {
    const own = createFakeGpu()
    const buffer = new GlobalLegacyBufferGPU(own.host, { initialCapacityQuads: 64 })
    buffer.addSection('a', geometry(2), 0, 0, 0)
    own.writes.length = 0
    buffer.addSection('b', geometry(3), 0, 0, 0)
    // b sits at quads 2..4: 4 vertices of 16 bytes each, and one word each
    expect(own.writes).toEqual([
      { start: 2 * VERTS_PER_QUAD * 16, bytes: 3 * VERTS_PER_QUAD * 16 },
      { start: 2 * 4, bytes: 3 * 4 }
    ])
  })
})
