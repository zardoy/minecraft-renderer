import * as THREE from 'three'
import { beforeEach, expect, test, vi } from 'vitest'

vi.mock('../../../lib/utils', async () => (await import('./fakeCanvas')).fakeUtils())

import type { BlockEntityMetadata } from '../../../mesher-shared/blockEntityMetadata'
import { SceneOrigin } from '../../sceneOrigin'
import { type BlockEntityHost, BlockEntityObjects } from '../blockEntityObjects'
import { headQuads } from '../blockEntityQuads'
import { letterPlaces } from '../letterSheets'
import { drawnTexts } from './fakeCanvas'

const text = (value: string) => ({ type: 'compound', name: '', value: { Text1: { type: 'string', value: JSON.stringify({ text: value }) } } })
const light = { blockLightNorm: 1, skyLightNorm: 0 }
const sign = { isWall: false, isHanging: false, rotation: 0, ...light }
const attached = { isWall: false, rotation: 0, ...light }
const found = (metadata: Partial<BlockEntityMetadata>): BlockEntityMetadata => ({ signs: {}, heads: {}, banners: {}, ...metadata })

const list = (value: unknown[]) => ({ type: 'list', value: { type: 'compound', value } })
const bannerWith = (patterns: string[]) => ({
  type: 'compound',
  name: '',
  value: { Patterns: list(patterns.map(value => ({ Pattern: { type: 'string', value }, Color: { type: 'int', value: 14 } }))) }
})
const SKIN = Buffer.from(JSON.stringify({ textures: { SKIN: { url: 'http://textures.minecraft.net/texture/1' } } })).toString('base64')
const head = {
  type: 'compound',
  name: '',
  value: {
    SkullOwner: {
      type: 'compound',
      value: { Properties: { type: 'compound', value: { textures: list([{ Value: { type: 'string', value: SKIN } }]) } } }
    }
  }
}

/** `world`: the data the page has. A renderer on the page gets it during the call, one in a worker later and as a copy. */
function setup(world: Record<string, unknown>, isInWorker = false) {
  const waiting: string[][] = []
  const scene = new THREE.Scene()
  const host = {
    sceneOrigin: new SceneOrigin(scene),
    version: '1.21.4',
    worldRendererConfig: {},
    requestBlockEntities(positions: string[]) {
      waiting.push(positions)
      if (!isInWorker) answer()
    }
  }
  const objects = new BlockEntityObjects(host as unknown as BlockEntityHost)
  const answer = () => {
    for (const positions of waiting.splice(0)) {
      const data = Object.fromEntries(positions.map(position => [position, world[position]]))
      objects.setData(isInWorker ? structuredClone(data) : data)
    }
    objects.update()
  }
  return { objects, answer, host }
}

const geometryOf = (group: THREE.Group) => (group.children[0] as THREE.Mesh | undefined)?.geometry
const quadsIn = (group: THREE.Group) => (geometryOf(group)?.index?.count ?? 0) / 6

beforeEach(() => {
  drawnTexts.length = 0
})

test.each([false, true])('a new mesh of the section keeps what did not change (in a worker: %s)', isInWorker => {
  const { objects, answer, host } = setup({ '1,2,3': text('一二三'), '4,2,3': text('三四') }, isInWorker)
  const signs = { '1,2,3': sign, '4,2,3': sign }
  const group = objects.showSection('0,0,0', found({ signs }))!
  answer()
  expect(group.children).toHaveLength(1)
  expect(quadsIn(group)).toBe(5)
  // every letter once
  expect(drawnTexts).toEqual(['一', '二', '三', '四'])
  const before = geometryOf(group)

  expect(objects.showSection('0,0,0', found({ signs }))).toBe(group)
  answer()
  expect(geometryOf(group)).toBe(before)

  // one was broken
  objects.showSection('0,0,0', found({ signs: { '4,2,3': sign } }))
  answer()
  expect(quadsIn(group)).toBe(2)

  objects.showSection('0,0,0', found({}))
  expect(objects.groups.size).toBe(0)
  expect(host.sceneOrigin.trackedCount).toBe(0)
})

test('text that comes after the block, or changes, is shown without a new mesh of the section', () => {
  const { objects } = setup({ '-1,-2,3': text('') })
  const group = objects.showSection('-16,-16,0', found({ signs: { '-1,-2,3': sign } }))!
  objects.update()
  expect(group.children).toHaveLength(0)
  objects.setData({ '-1,-2,3': text('一二三四五') })
  objects.update()
  expect(quadsIn(group)).toBe(5)
  objects.setData({ '-1,-2,3': text('一二三') })
  objects.update()
  expect(quadsIn(group)).toBe(3)
  // of a section that is not there
  objects.setData({ '100,2,3': text('六') })
  objects.update()
  expect(drawnTexts).not.toContain('六')
})

test('a sign that was turned keeps its old text until the new one is there', () => {
  const { objects, answer } = setup({ '1,2,3': text('一二三') }, true)
  const group = objects.showSection('0,0,0', found({ signs: { '1,2,3': sign } }))!
  answer()
  const before = geometryOf(group)
  objects.showSection('0,0,0', found({ signs: { '1,2,3': { ...sign, rotation: 4 } } }))
  objects.update()
  expect(geometryOf(group)).toBe(before)
  answer()
  expect(geometryOf(group)).not.toBe(before)
  expect(quadsIn(group)).toBe(3)
})

test('the text is in front of its board and can be read from there', () => {
  const { objects } = setup({ '1,2,3': text('一二') })
  const group = objects.showSection('0,0,0', found({ signs: { '1,2,3': sign } }))!
  objects.update()
  const position = geometryOf(group)!.getAttribute('position')
  const [topLeft, bottomLeft, bottomRight] = [0, 1, 2].map(i => new THREE.Vector3().fromBufferAttribute(position, i)) as [
    THREE.Vector3,
    THREE.Vector3,
    THREE.Vector3
  ]
  expect(topLeft.z).toBeCloseTo(3.5 + 0.75 / 16 + 0.004, 5)
  expect(topLeft.y).toBeGreaterThan(bottomLeft.y)
  expect(bottomRight.x).toBeGreaterThan(bottomLeft.x)
  // both letters around the middle
  const last = new THREE.Vector3().fromBufferAttribute(position, 6)
  expect(1.5 - topLeft.x).toBeCloseTo(last.x - 1.5, 1)
})

test('other light only changes the colours', async () => {
  const { objects } = setup({ '1,2,3': head, '5,2,3': text('一') })
  const show = (blockLightNorm: number) =>
    objects.showSection('0,0,0', found({ signs: { '5,2,3': { ...sign, blockLightNorm } }, heads: { '1,2,3': { ...attached, blockLightNorm } } }))!
  const group = show(1)
  await vi.waitFor(() => {
    objects.update()
    expect(quadsIn(group)).toBe(1 + 6 + 6 * 2)
  })
  const geometry = geometryOf(group)!
  const colors = geometry.getAttribute('color').array
  const lit = Math.max(...colors.filter((_, i) => i % 4 !== 3))
  show(0)
  objects.update()
  expect(geometryOf(group)).toBe(geometry)
  expect(Math.max(...colors.filter((_, i) => i % 4 !== 3))).toBeLessThan(lit)
  // and the time of day, for what stands under the sky
  show(1)
  objects.lights.setSkyLevel(0.3)
  objects.update()
  expect(Math.max(...colors.filter((_, i) => i % 4 !== 3))).toBe(lit)
})

test('all sides of a head can be seen from outside', () => {
  const meta = { isWall: false, rotation: 3, ...light }
  const { positions } = headQuads(new THREE.Vector3(), meta, { x: 0, y: 0, width: 64, height: 16 })
  const corner = (index: number) => new THREE.Vector3().fromArray(positions, index * 3)
  const middle = new THREE.Vector3(0.5, 0.245, 0.5)
  // the first six are the head itself, the others its hat with both sides
  for (let quad = 0; quad < 6; quad++) {
    const [a, b, c] = [corner(quad * 4), corner(quad * 4 + 1), corner(quad * 4 + 2)]
    const normal = b.clone().sub(a).cross(c.clone().sub(b))
    expect(normal.dot(a.add(c).divideScalar(2).sub(middle))).toBeGreaterThan(0)
  }
})

test('plain banners take no mesh, those with a pattern one picture for all that are the same', async () => {
  const { objects } = setup({ '1,2,3': bannerWith([]), '2,2,3': bannerWith(['cre']), '3,2,3': bannerWith(['cre']) })
  const group = objects.showSection('0,0,0', found({ banners: { '1,2,3': attached } }))!
  objects.update()
  expect(group.children).toHaveLength(0)
  objects.showSection('0,0,0', found({ banners: { '1,2,3': attached, '2,2,3': attached, '3,2,3': { ...attached, isWall: true } } }))
  await vi.waitFor(() => {
    objects.update()
    // the one on a wall only has a front
    expect(quadsIn(group)).toBe(3)
  })
  const uv = geometryOf(group)!.getAttribute('uv').array
  expect([...uv.slice(0, 8)]).toEqual([...uv.slice(16, 24)])
})

test('letters the game has a picture of are shown when it is loaded', async () => {
  const { objects } = setup({ '1,2,3': text('Hi, мир') })
  const group = objects.showSection('0,0,0', found({ signs: { '1,2,3': sign } }))!
  objects.update()
  expect(group.children).toHaveLength(0)
  await vi.waitFor(() => {
    objects.update()
    expect(quadsIn(group)).toBe(6)
  })
  expect(drawnTexts).toEqual([])
  expect(letterPlaces.get('A')).toMatchObject({ x: 8, y: 32 })
  expect(letterPlaces.get('~')).toMatchObject({ x: 14 * 8, y: 56 })
})
