import * as THREE from 'three'
import { beforeEach, expect, test, vi } from 'vitest'

const made = vi.hoisted(() => ({ signs: [] as string[], released: 0 }))
vi.mock('../entity/EntityMesh', () => ({ getMesh: vi.fn() }))
vi.mock('../signTextureCache', async () => {
  const { Texture } = await import('three')
  return {
    getSignTexture: (_host: unknown, data: { Text1: string }) => {
      made.signs.push(data.Text1)
      return data.Text1 ? new Texture() : undefined
    },
    releaseSignTexture: () => made.released++,
    disposeAllSignTextures() {}
  }
})
vi.mock('../bannerRenderer', async original => ({
  ...(await original<typeof import('../bannerRenderer')>()),
  getBannerTexture: () => new THREE.Texture(),
  releaseBannerTexture() {}
}))

import { type BlockEntityHost, BlockEntityObjects } from '../blockEntityObjects'
import { SceneOrigin } from '../sceneOrigin'
import type { BlockEntityMetadata } from '../../mesher-shared/blockEntityMetadata'

const text = (value: string) => ({ type: 'compound', name: '', value: { Text1: { type: 'string', value } } })
const sign = { isWall: false, isHanging: false, rotation: 0 }
const banner = { isWall: false, rotation: 0, blockName: 'white_banner', blockLightNorm: 1, skyLightNorm: 0 }
const found = (metadata: Partial<BlockEntityMetadata>): BlockEntityMetadata => ({ signs: {}, heads: {}, banners: {}, ...metadata })

/** `world`: the data the page has. A renderer on the page gets it during the call, one in a worker later and as a copy. */
function setup(world: Record<string, unknown>, isInWorker = false) {
  const waiting: string[][] = []
  const host = {
    sceneOrigin: new SceneOrigin(new THREE.Scene()),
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
  }
  return { objects, answer }
}

beforeEach(() => {
  made.signs = []
  made.released = 0
})

test.each([false, true])('a new mesh of the section keeps what did not change (in a worker: %s)', isInWorker => {
  const world: Record<string, unknown> = { '1,2,3': text('one'), '4,2,3': text('two') }
  const { objects, answer } = setup(world, isInWorker)
  const group = objects.showSection('0,0,0', found({ signs: { '1,2,3': sign, '4,2,3': sign } }))!
  answer()
  expect(made.signs).toEqual(['one', 'two'])
  const [first, second] = group.children

  expect(objects.showSection('0,0,0', found({ signs: { '1,2,3': sign, '4,2,3': sign } }))).toBe(group)
  answer()
  expect(group.children).toEqual([first, second])
  expect(made.signs).toHaveLength(2)

  // one was broken
  objects.showSection('0,0,0', found({ signs: { '1,2,3': sign } }))
  answer()
  expect(group.children).toEqual([first])
  expect(made.released).toBe(1)

  objects.showSection('0,0,0', found({}))
  expect(objects.groups.size).toBe(0)
  expect(made.released).toBe(2)
})

test('text that comes after the block, or changes, is shown without a new mesh', () => {
  const { objects } = setup({ '-1,-2,3': text('') })
  const group = objects.showSection('-16,-16,0', found({ signs: { '-1,-2,3': sign } }))!
  expect(group.children).toHaveLength(0)
  objects.setData({ '-1,-2,3': text('hello') })
  expect(group.children).toHaveLength(1)
  objects.setData({ '-1,-2,3': text('bye') })
  expect(made.signs).toEqual(['', 'hello', 'bye'])
  expect(group.children).toHaveLength(1)
  // of a section that is not there
  objects.setData({ '100,2,3': text('nobody sees it') })
  expect(made.signs).toHaveLength(3)
})

test('a sign that was turned keeps its old text until the new one is there', () => {
  const { objects, answer } = setup({ '1,2,3': text('one') }, true)
  const group = objects.showSection('0,0,0', found({ signs: { '1,2,3': sign } }))!
  answer()
  const [before] = group.children
  objects.showSection('0,0,0', found({ signs: { '1,2,3': { ...sign, rotation: 4 } } }))
  expect(group.children).toEqual([before])
  answer()
  expect(group.children).toHaveLength(1)
  expect(group.children[0]).not.toBe(before)
})

test('other light only changes the colour of a banner', () => {
  const { objects } = setup({ '1,2,3': text('') })
  const group = objects.showSection('0,0,0', found({ banners: { '1,2,3': banner } }))!
  const [object] = group.children
  const { color } = (object!.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>).material
  const lit = color.r
  objects.showSection('0,0,0', found({ banners: { '1,2,3': { ...banner, blockLightNorm: 0 } } }))
  expect(group.children).toEqual([object])
  expect(color.r).toBeLessThan(lit)
})
