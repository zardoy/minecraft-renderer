import { expect, test } from 'vitest'
import { blockEntityBrightness } from '../../../lib/blockEntityLighting'
import { BlockEntityLights } from '../blockEntityLights'

test('the sky light is less at night, and everybody is told', () => {
  const lights = new BlockEntityLights()
  expect(lights.brightnessOf(0, 1)).toBe(1)
  lights.setSkyLevel(4 / 15)
  expect(lights.brightnessOf(0, 1)).toBeCloseTo(blockEntityBrightness(0, 1, 4 / 15), 5)
  expect(lights.brightnessOf(1, 1)).toBe(1)
  const { revision } = lights
  lights.setSkyLevel(4 / 15)
  expect(lights.revision).toBe(revision)
  lights.setLightmapParams({ minBrightness: 0.5 })
  expect(lights.revision).toBeGreaterThan(revision)
})
