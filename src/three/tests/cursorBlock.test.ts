import * as THREE from 'three'
import { Vec3 } from 'vec3'
import { expect, test, vi } from 'vitest'
import { CursorBlock, type CursorBlockHost } from '../world/cursorBlock'
import { SceneOrigin } from '../sceneOrigin'

vi.mock('../threeJsUtils', () => ({ loadThreeJsTextureFromUrl: async () => new THREE.Texture() }))

const FULL = { position: { x: 0.5, y: 0.5, z: 0.5 }, width: 1, height: 1, depth: 1 }
const SLAB = { position: { x: 0.5, y: 0.25, z: 0.5 }, width: 1, height: 0.5, depth: 1 }
const STEP = { position: { x: 0.5, y: 0.75, z: 0.25 }, width: 1, height: 0.5, depth: 0.5 }

const setup = () => {
  const scene = new THREE.Scene()
  let onGameMode = () => {}
  const unsubscribe = vi.fn()
  const host = {
    sceneOrigin: new SceneOrigin(scene),
    worldRendererConfig: { highlightBlockColor: 'auto' },
    playerStateReactive: { gameMode: 'survival' },
    onReactivePlayerStateUpdated(_key: string, callback: () => void) {
      onGameMode = callback
      callback()
      return unsubscribe
    },
    renderer: { getPixelRatio: () => 2 }
  }
  const cursor = new CursorBlock(host as unknown as CursorBlockHost)
  const outline = scene.getObjectByName('blockOutline')!
  const boxes = () => outline.children.filter(child => child.visible) as THREE.Mesh[]
  return { scene, host, cursor, outline, boxes, unsubscribe, changeGameMode: () => onGameMode() }
}

test('outlines every shape of the block looked at, and reuses the boxes for the next block', () => {
  const { cursor, outline, boxes } = setup()
  expect(outline.visible).toBe(false)

  cursor.setHighlightCursorBlock(new Vec3(10, 64, -3), [SLAB, STEP])
  expect(outline.visible).toBe(true)
  expect(outline.position.toArray()).toEqual([10, 64, -3])
  expect(boxes()).toHaveLength(2)
  expect(boxes()[1]!.scale.y).toBeCloseTo(0.5, 3)
  const [first, second] = boxes()

  cursor.setHighlightCursorBlock(new Vec3(11, 64, -3), [FULL])
  expect(boxes()).toEqual([first])
  expect(first!.scale.y).toBeCloseTo(1, 3)

  cursor.setHighlightCursorBlock(new Vec3(12, 64, -3), [SLAB, STEP])
  expect(boxes()).toEqual([first, second])
  expect(second!.geometry).toBe(first!.geometry)

  cursor.setHighlightCursorBlock(null)
  expect(outline.visible).toBe(false)
})

test('hiding the lines survives a new target, not looking at a block stays hidden', () => {
  const { cursor, outline } = setup()
  cursor.cursorLinesHidden = true
  cursor.setHighlightCursorBlock(new Vec3(0, 0, 0), [FULL])
  expect(outline.visible).toBe(false)
  cursor.cursorLinesHidden = false
  expect(outline.visible).toBe(true)
  cursor.setHighlightCursorBlock(null)
  cursor.cursorLinesHidden = false
  expect(outline.visible).toBe(false)
})

test('a new line colour reaches the outline already on screen', () => {
  const { cursor, host, boxes, changeGameMode } = setup()
  cursor.setHighlightCursorBlock(new Vec3(0, 0, 0), [FULL])
  const color = () => (boxes()[0]!.material as THREE.MeshBasicMaterial).color.getHex()
  expect(color()).toBe(0x00_00_00)
  host.playerStateReactive.gameMode = 'creative'
  changeGameMode()
  expect(color()).toBe(0x40_80_ff)
  host.worldRendererConfig.highlightBlockColor = 'classic'
  cursor.render()
  expect(color()).toBe(0x00_00_00)
})

test('the cracks cover the dug shape; dispose removes everything', async () => {
  const { cursor, scene, unsubscribe } = setup()
  await Promise.resolve()
  cursor.updateBreakAnimation({ x: 5, y: 60, z: 5 }, 4, SLAB)
  expect(cursor.blockBreakMesh.visible).toBe(true)
  expect(cursor.blockBreakMesh.position.toArray()).toEqual([5.5, 60.25, 5.5])
  cursor.updateBreakAnimation(undefined, null)
  expect(cursor.blockBreakMesh.visible).toBe(false)
  cursor.dispose()
  expect(scene.children).toEqual([])
  expect(unsubscribe).toHaveBeenCalled()
})
