import * as THREE from 'three'
import { beforeAll, expect, test, vi } from 'vitest'
import { SceneOrigin } from '../sceneOrigin'
import { ThreeJsMedia, type MediaHost } from '../threeJsMedia'

vi.mock('../documentRenderer', () => ({ isWebWorker: false }))

beforeAll(() => {
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(
        public width: number,
        public height: number
      ) {}
      getContext() {
        return null
      }
    }
  )
  vi.spyOn(THREE.TextureLoader.prototype, 'load').mockImplementation(() => new THREE.Texture())
})

function createHost() {
  const scene = new THREE.Scene()
  const visible = { value: true }
  const host = {
    scene,
    camera: new THREE.PerspectiveCamera(),
    sceneOrigin: new SceneOrigin(scene),
    onRender: [] as MediaHost['onRender'],
    onWorldSwitched: [] as MediaHost['onWorldSwitched'],
    worldRendererConfig: { volume: 1 } as MediaHost['worldRendererConfig'],
    soundSystem: undefined,
    cursorBlock: { cursorLinesHidden: false },
    reactiveState: { world: { intersectMedia: null } },
    onReactiveConfigUpdated: vi.fn(),
    shouldObjectVisible: () => visible.value
  } satisfies MediaHost
  return { host, scene, visible }
}

const image = () => ({ position: { x: 1, y: 2, z: 3 }, size: { width: 2, height: 1 }, src: 'https://example.com/a.png' })

test('an image is part of the scene and shows only over loaded chunks', () => {
  const { host, scene, visible } = createHost()
  const media = new ThreeJsMedia(host)
  media.addMedia('a', image())
  const { mesh } = media.customMedia.get('a')!
  expect(scene.children).toContain(mesh)

  visible.value = false
  for (const onRender of host.onRender) onRender(0)
  expect(mesh.visible).toBe(false)
  visible.value = true
  for (const onRender of host.onRender) onRender(0)
  expect(mesh.visible).toBe(true)
})

test('everything goes away on a world switch', () => {
  const { host, scene } = createHost()
  const media = new ThreeJsMedia(host)
  media.addMedia('a', image())
  media.addMedia('b', image())
  for (const onWorldSwitched of host.onWorldSwitched) onWorldSwitched()
  expect(media.customMedia.size).toBe(0)
  expect(scene.children).toHaveLength(0)
})
