import * as THREE from 'three/webgpu'
import { describe, expect, it, vi } from 'vitest'

import { defaultWorldRendererConfig } from '../../graphicsBackend/config'
import { createAtlasFrameWriter } from '../atlasFrameWriter'
import { AtlasMipmaps, SMALL_HOLE, SMALL_SOLID, buildLevels, halve } from '../atlasMipmaps'
import { BlockEffectsGPU } from '../blockEffectsGPU'

const image = (width: number, height: number, color: (x: number, y: number) => number[]) => {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4)
  return { data, width, height }
}
const pixel = ({ data, width }: { data: Uint8Array; width: number }, x: number, y: number) => [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 4)]

describe('halve', () => {
  it('averages light, not numbers: half black, half white is brighter than 128', () => {
    const half = halve(image(2, 2, x => (x ? [255, 255, 255, 255] : [0, 0, 0, 255])))
    expect(pixel(half, 0, 0)).toEqual([180, 180, 180, 255])
  })

  it('lets see-through texels count less, their colour is arbitrary', () => {
    const half = halve(image(2, 2, x => (x ? [200, 100, 50, 200] : [0, 0, 0, 0])))
    expect(pixel(half, 0, 0)).toEqual([200, 100, 50, 100])
  })
})

describe('buildLevels', () => {
  it('has 8, 4, 2 and 1 px per tile and never mixes two tiles', () => {
    const levels = buildLevels(
      image(
        48,
        16,
        x =>
          [
            [250, 0, 0, 255],
            [0, 250, 0, 255],
            [0, 0, 250, 180]
          ][x >> 4]!
      )
    )
    expect(levels.map(l => [l.width, l.height])).toEqual([
      [24, 8],
      [12, 4],
      [6, 2],
      [3, 1]
    ])
    expect([0, 1, 2].map(x => pixel(levels[3]!, x, 0))).toEqual([
      [250, 0, 0, 255],
      [0, 250, 0, 255],
      [0, 0, 250, 180]
    ])
  })

  it('keeps the share of holes of leaves in every level, and the holes do not darken them', () => {
    const levels = buildLevels(image(16, 16, (x, y) => (x % 4 === 0 && y % 4 < 3 ? [0, 0, 0, 0] : [100, 120, 80, 255])))
    // 3 of 16 texels are holes
    expect(levels.map(({ data }) => data.filter((v, i) => i % 4 === 3 && v === SMALL_HOLE).length)).toEqual([12, 3, 1, 0])
    for (const { data } of levels) {
      for (let i = 0; i < data.length; i += 4) if (data[i + 3] === SMALL_SOLID) expect([...data.slice(i, i + 3)]).toEqual([100, 120, 80])
    }
  })

  it('leaves tiles that are mostly holes empty and does not touch the source', () => {
    const source = image(32, 16, (x, y) => (x < 16 && y > 4 ? [9, 9, 9, 0] : [100, 100, 100, 255]))
    const levels = buildLevels(source)
    for (const level of levels) {
      expect(pixel(level, 0, 0)).toEqual([0, 0, 0, 0])
      expect(pixel(level, level.width - 1, 0)).toEqual([100, 100, 100, 255])
    }
    expect(pixel(source, 0, 0)).toEqual([100, 100, 100, 255])
  })
})

describe('AtlasMipmaps', () => {
  const setup = () => {
    const writeTexture = vi.fn()
    const renderer = { initTexture: vi.fn(), backend: { device: { queue: { writeTexture } }, get: () => ({ texture: 'gpu' }) } } as any
    const mipmaps = new AtlasMipmaps(buildLevels(image(64, 32, () => [50, 60, 70, 255])))
    return { writeTexture, renderer, mipmaps }
  }

  it('gives the pixels back once the GPU has them', () => {
    const { mipmaps } = setup()
    const levels = mipmaps.texture.mipmaps as unknown as Array<{ data: Uint8Array }>
    expect(levels.map(l => l.data.length)).toEqual([32 * 16 * 4, 16 * 8 * 4, 8 * 4 * 4, 4 * 2 * 4])
    mipmaps.texture.onUpdate!(mipmaps.texture)
    expect(levels.map(l => l.data.length)).toEqual([0, 0, 0, 0])
    expect(mipmaps.texture.image.width).toBe(32)
  })

  it('writes animated frames to every level, only for the atlas it belongs to', () => {
    const { writeTexture, renderer, mipmaps } = setup()
    const atlasTexture = new THREE.Texture()
    const writer = createAtlasFrameWriter(renderer, { atlasTexture, mipmaps })
    const strip = { image: image(16, 48, (_, y) => (y >> 4 === 1 ? [200, 0, 0, 255] : [0, 0, 0, 255])) } as any
    const region = new THREE.Box2(new THREE.Vector2(0, 16), new THREE.Vector2(16, 32)) as any
    writer.copyTextureToTexture(strip, atlasTexture as any, region, new THREE.Vector2(48, 16) as any)
    const calls = writeTexture.mock.calls.slice(1)
    expect(calls.map(([to, , , size]) => [to.mipLevel, to.origin, size])).toEqual([
      [0, [24, 8], [8, 8]],
      [1, [12, 4], [4, 4]],
      [2, [6, 2], [2, 2]],
      [3, [3, 1], [1, 1]]
    ])
    expect([...calls[3]![1]]).toEqual([200, 0, 0, 255])

    writeTexture.mockClear()
    writer.copyTextureToTexture(strip, new THREE.Texture() as any, region, new THREE.Vector2(48, 16) as any)
    expect(writeTexture).toHaveBeenCalledTimes(1)
  })
})

describe('the setting', () => {
  it('0 allocates nothing and keeps the shader as it was; other levels share one shader', () => {
    const build = vi.spyOn(AtlasMipmaps, 'of').mockImplementation(() => new AtlasMipmaps(buildLevels(image(16, 16, () => [1, 2, 3, 255]))))
    const effects = new BlockEffectsGPU({ width: 16, height: 16, tileSize: 16, textures: {} } as any, new THREE.Texture())
    const sync = (mipmapLevels: number) =>
      effects.sync(
        {
          ...defaultWorldRendererConfig,
          wavingGrass: false,
          waterEffects: false,
          heldLight: false,
          colorGrading: 'off',
          sunShadows: 'off',
          bloom: false,
          mipmapLevels
        },
        0,
        new THREE.Vector3()
      )
    sync(0)
    expect(build).not.toHaveBeenCalled()
    expect([effects.switches.mipmaps, effects.version]).toEqual([false, 0])
    sync(4)
    sync(2)
    expect(build).toHaveBeenCalledTimes(1)
    expect([effects.switches.mipmaps, effects.version, effects.uniforms.mipmapLevels.value]).toEqual([true, 1, 2])
    sync(0)
    expect([effects.switches.mipmaps, effects.version]).toEqual([false, 2])
    build.mockRestore()
  })
})
