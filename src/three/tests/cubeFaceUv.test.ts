import { test, expect, vi } from 'vitest'
import * as THREE from 'three'
import { SHADER_CUBES_FORMAT_VERSION } from '../../mesher-shared/shaderCubeFormat'
import { SIDES } from '../../world-mesher/sides'
import { FACE_UV_TERMS, buildFaceUvGlsl, shaderCubeFaceUv, cubeBlockVertexShader } from '../shaders/cubeBlockShader'
import { createMeshesFromExport } from '../worldGeometryExport'

test('shaderCubeFaceUv: the same corner of the texture as in the vertex format, on all sides and mirrored', () => {
  for (const [side, { name, corners }] of SIDES.entries()) {
    for (const vertex of [0, 1, 2, 3]) {
      for (const [flipU, flipV] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true]
      ] as const) {
        // the shader counts the corners of the south and north side from the opposite one, and the lower side is turned by 180°
        const [, , , u, v] = corners[side >= 4 ? (vertex + 2) % 4 : vertex]!
        const turned = (value: number, isFlipped: boolean) => (isFlipped === (name === 'down') ? value : 1 - value)
        const [shaderU, shaderV] = shaderCubeFaceUv(side, vertex, flipU, flipV)
        expect([shaderU, shaderV]).toEqual([turned(u, flipU), turned(v, flipV)])
      }
    }
  }
})

test('buildFaceUvGlsl: 6 branches match FACE_UV_TERMS and vertex shader embeds generated table', () => {
  const glsl = buildFaceUvGlsl()
  for (let i = 0; i < 6; i++) {
    expect(glsl).toContain(`faceId == ${i}u`)
    const [ut, vt] = FACE_UV_TERMS[i]!
    const glslU = ut === 'u' ? 'u' : ut === 'v' ? 'v' : ut === '1-u' ? '1.0 - u' : '1.0 - v'
    const glslV = vt === 'u' ? 'u' : vt === 'v' ? 'v' : vt === '1-u' ? '1.0 - u' : '1.0 - v'
    expect(glsl).toContain(`vec2(${glslU}, ${glslV})`)
  }
  expect(cubeBlockVertexShader).toContain(glsl)
  expect(cubeBlockVertexShader).toContain('a_w2 >> 31u')
  expect(cubeBlockVertexShader).toContain('a_w0 >> 31u')
})

test('createMeshesFromExport: skips shader-cube sections with old formatVersion', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const material = new THREE.MeshBasicMaterial()
  const v3Words = new Uint32Array([1, 2, 3, 4])
  const v4Words = new Uint32Array([5, 6, 7, 8])

  const groups = createMeshesFromExport(
    {
      version: 'test',
      exportedAt: '',
      camera: { position: { x: 0, y: 0, z: 0 }, rotation: { pitch: 0, yaw: 0 } },
      sections: [
        {
          key: 'old',
          position: { x: 0, y: 0, z: 0 },
          geometry: { positions: [], normals: [], colors: [], skyLights: [], blockLights: [], uvs: [], indices: [] },
          shaderCubes: { words: v3Words, count: 1, formatVersion: 3 as unknown as typeof SHADER_CUBES_FORMAT_VERSION }
        },
        {
          key: 'new',
          position: { x: 16, y: 0, z: 0 },
          geometry: { positions: [], normals: [], colors: [], skyLights: [], blockLights: [], uvs: [], indices: [] },
          shaderCubes: { words: v4Words, count: 1, formatVersion: SHADER_CUBES_FORMAT_VERSION }
        }
      ]
    },
    material,
    new THREE.ShaderMaterial({ vertexShader: 'void main() {}', fragmentShader: 'void main() {}' })
  )

  expect(groups).toHaveLength(1)
  expect(groups[0]!.children).toHaveLength(1)
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0]![0]).toContain('Skipped 1 shader-cube section')
  expect(warn.mock.calls[0]![0]).toContain('3')
  expect(warn.mock.calls[0]![0]).toContain(String(SHADER_CUBES_FORMAT_VERSION))

  warn.mockRestore()
  material.dispose()
})
