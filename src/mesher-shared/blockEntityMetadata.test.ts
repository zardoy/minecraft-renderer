import { expect, it } from 'vitest'
import { blockEntityOf } from './blockEntityMetadata'

it.each([
  ['oak_sign', { rotation: 5 }, { kind: 'signs', meta: { isWall: false, isHanging: false, rotation: 5 } }],
  ['oak_wall_sign', { facing: 'north' }, { kind: 'signs', meta: { isWall: true, isHanging: false, rotation: 2 } }],
  ['cherry_hanging_sign', { rotation: '9' }, { kind: 'signs', meta: { isWall: false, isHanging: true, rotation: 9 } }],
  ['cherry_wall_hanging_sign', { facing: 'east' }, { kind: 'signs', meta: { isWall: true, isHanging: true, rotation: 3 } }],
  ['player_head', { rotation: 7 }, { kind: 'heads', meta: { isWall: false, rotation: 7 } }],
  ['player_wall_head', { facing: 'east' }, { kind: 'heads', meta: { isWall: true, rotation: 1 } }],
  ['pink_banner', { rotation: 3 }, { kind: 'banners', meta: { isWall: false, blockName: 'pink_banner', rotation: 3 } }],
  ['red_wall_banner', { facing: 'west' }, { kind: 'banners', meta: { isWall: true, blockName: 'red_wall_banner', rotation: 1 } }]
])('%s', (name, properties, blockEntity) => {
  expect(blockEntityOf(name, properties)).toEqual(blockEntity)
})

it('is nothing for other blocks', () => {
  for (const name of ['stone', 'chest', 'zombie_head', 'skeleton_skull']) expect(blockEntityOf(name, {})).toBeUndefined()
})
