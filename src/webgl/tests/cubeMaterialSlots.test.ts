import * as THREE from 'three'
import { expect, test } from 'vitest'
import { createCubeBlockMaterial, createCubeShadowCasterMaterial } from '../shaders/cubeBlockShader'

// three >= 188 binds `position` to attribute slot 0 unless the material names another attribute for it; the shader has
// `layout(location = 0) in uint a_w0`, and two attributes in one slot do not link: no full block would be drawn
test('cube materials claim attribute slot 0 for the attribute their shader puts there', () => {
  const material = createCubeBlockMaterial()
  const shadow = createCubeShadowCasterMaterial(material, { value: new THREE.Matrix4() })
  for (const m of [material, shadow, material.clone()]) {
    const inSlot0 = /layout\(location = 0\) in \w+ (\w+);/.exec(m.vertexShader)?.[1]
    expect(inSlot0).toBeTruthy()
    expect(m.index0AttributeName).toBe(inSlot0)
  }
})
