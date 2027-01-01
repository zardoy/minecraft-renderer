import { expect, test } from 'vitest'
import { bannerLayers } from '../bannerCloth'
import { PictureAtlas } from '../pictureAtlas'

const picture = (width: number, height: number, value: number) => ({ width, height, pixels: new Uint8Array(width * height * 4).fill(value) })

test('grows with its pictures, which stay where they are', () => {
  const atlas = new PictureAtlas(1024)
  const first = atlas.add('first', picture(10, 20, 7))!
  let count = 1
  while (atlas.add(`${count}`, picture(100, 100, 9))) count++
  expect(count).toBeGreaterThan(64)
  const { data, width } = atlas.texture.image as { data: Uint8Array; width: number }
  expect(width).toBe(1024)
  expect(atlas.texture.repeat.x).toBe(1 / 1024)
  expect(atlas.get('first')).toBe(first)
  const at = (x: number, y: number) => data[(y * width + x) * 4]
  expect([at(first.x, first.y), at(first.x + 9, first.y + 19), at(first.x - 4, first.y - 4), at(first.x + 13, first.y)]).toEqual([7, 7, 7, 7])
  expect(at(first.x + 14, first.y)).not.toBe(7)

  atlas.clear()
  expect(atlas.get('first')).toBeUndefined()
  expect(atlas.add('again', picture(100, 100, 9))).toBeDefined()
})

test('the patterns of a banner before and since 1.20.5', () => {
  const [old] = bannerLayers({ Patterns: [{ Pattern: 'cre', Color: 14 }] })
  const [now] = bannerLayers({ patterns: [{ pattern: 'minecraft:creeper', color: 'red' }] })
  expect(old).toEqual(now)
  expect(old!.color).toBe('#b02e26')
  expect(bannerLayers({ Patterns: [] })).toEqual([])
  expect(bannerLayers({ Patterns: [{ Pattern: 'nobody knows', Color: 1 }] })).toEqual([])
})
