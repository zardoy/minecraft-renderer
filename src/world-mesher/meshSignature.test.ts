import { beforeAll, expect, it } from 'vitest'
import { meshSignature } from './meshSignature'
import { meshOf, prepareMesher, TestSection } from './testSection'

const partsOf = (section: TestSection, config = {}) => meshSignature(meshOf(section, config)).split(':')

beforeAll(prepareMesher)

it('tells what is drawn from the light on it', () => {
  const section = () => new TestSection('1.21.4').set(4, 4, 4, 'stone').set(8, 4, 8, 'water')
  const [shape, shading] = partsOf(section())
  expect(partsOf(section())).toEqual([shape, shading])
  const [sameShape, otherShading] = partsOf(section().setLight(4, 5, 4, { block: 9, sky: 0 }))
  expect(sameShape).toBe(shape)
  expect(otherShading).not.toBe(shading)
  expect(partsOf(section().set(9, 4, 8, 'water'))[0]).not.toBe(shape)
  expect(partsOf(section().set(4, 4, 4, 'dirt'))[0]).not.toBe(shape)
  expect(partsOf(section().set(4, 4, 4, 'dirt'), { shaderCubeBlocks: true })[0]).not.toBe(partsOf(section(), { shaderCubeBlocks: true })[0])
})

it('is the same for no mesh and for one with nothing in it', () => {
  expect(meshSignature(meshOf(new TestSection('1.21.4')))).toBe(meshSignature(undefined))
})
