import * as THREE from 'three/webgpu'
import { describe, expect, it, vi } from 'vitest'

import { defaultWorldRendererConfig, type WorldRendererConfig } from '../../graphicsBackend/config'
import { createAtlasFrameWriter } from '../atlasFrameWriter'
import { BlockEffectsGPU } from '../blockEffectsGPU'
import { createCullUniforms } from '../cullCompute'
import { SunShadowsGPU } from '../sunShadowsGPU'

const atlas = { width: 64, height: 32, tileSize: 16, textures: { oak_leaves: { u: 0, v: 0, su: 0.25, sv: 0.5 } } } as any
const config = (overrides: Partial<WorldRendererConfig> = {}): WorldRendererConfig => ({
  ...defaultWorldRendererConfig,
  wavingGrass: false,
  waterEffects: false,
  heldLight: false,
  colorGrading: 'off',
  sunShadows: 'off',
  bloom: false,
  ...overrides
})
const origin = new THREE.Vector3()

describe('BlockEffectsGPU', () => {
  it('asks for new shaders only when an effect goes on or off', () => {
    const effects = new BlockEffectsGPU(atlas)
    effects.sync(config(), 0, origin)
    expect(effects.version).toBe(0)

    effects.sync(config({ colorGrading: 'warm' }), 16, origin)
    expect(effects.version).toBe(1)
    const warm = effects.uniforms.gradeTint.value.toArray()
    // another look is other numbers in the same shader, time and camera are uniforms
    effects.sync(config({ colorGrading: 'vivid' }), 32, new THREE.Vector3(5, 0, 5))
    expect(effects.version).toBe(1)
    expect(effects.uniforms.gradeTint.value.toArray()).not.toEqual(warm)

    effects.sync(config(), 48, origin)
    expect(effects.version).toBe(2)
  })

  it('hands the held lights to the shaders relative to the eye, and turns off the ones that are gone', () => {
    const effects = new BlockEffectsGPU(atlas)
    const lights = () => effects.uniforms.heldLights.map(({ value }) => value.toArray())
    const eye = { x: 1000, y: 65, z: -20 }
    effects.setHeldLights(
      [
        { ...eye, level: 14 },
        { x: 1003, y: 66, z: -24, level: 10 }
      ],
      eye
    )
    expect(lights()).toEqual([
      [0, 0, 0, 16],
      [3, 1, -4, 12],
      [0, 0, 0, 0],
      [0, 0, 0, 0]
    ])
    effects.setHeldLights([], eye)
    expect(lights().map(light => light[3])).toEqual([0, 0, 0, 0])
    // nobody holds anything: still the same shader, so that a torch in the hand never waits for a new one
    expect(effects.version).toBe(0)
  })

  it('reflects the sun by day and the moon by night, and neither at the horizon', () => {
    const effects = new BlockEffectsGPU(atlas)
    const sky = { zenith: new THREE.Color(0, 0, 1), horizon: new THREE.Color(1, 1, 1) }
    const glint = (sun?: THREE.Vector3) => {
      effects.setReflected(sky, sun)
      const { glintStrength, glintDirection } = effects.uniforms
      return { brightness: glintStrength.value, up: glintDirection.value.y }
    }
    const [day, night] = [glint(new THREE.Vector3(0, 1, 0)), glint(new THREE.Vector3(0, -1, 0))]
    expect([day.up, night.up]).toEqual([1, 1])
    expect(day.brightness).toBeGreaterThan(night.brightness * 2)
    expect(night.brightness).toBeGreaterThan(0)
    for (const height of [0.005, -0.005]) expect(glint(new THREE.Vector3(1, height, 0)).brightness).toBe(0)
    expect(glint(undefined).brightness).toBe(0)
  })

  it('has a golden sun, more so when it is low', () => {
    const effects = new BlockEffectsGPU(atlas)
    const sky = { zenith: new THREE.Color(0, 0, 1), horizon: new THREE.Color(1, 1, 1) }
    const blueAt = (height: number) => {
      effects.setReflected(sky, new THREE.Vector3(1, height, 0))
      const { r, g, b } = effects.uniforms.glintColor.value
      expect(r > g && g > b).toBe(true)
      return b
    }
    expect(blueAt(0.1)).toBeLessThan(blueAt(1))
  })

  it('never compiles shadows in without a map to read', () => {
    const effects = new BlockEffectsGPU(atlas)
    effects.sync(config({ sunShadows: 'normal' }), 0, origin)
    expect(effects.switches.sunShadows).toBe('off')
    effects.shadowMap = new THREE.DepthTexture(1, 1)
    effects.sync(config({ sunShadows: 'normal' }), 0, origin)
    expect(effects.switches.sunShadows).toBe('normal')
  })
})

describe('createAtlasFrameWriter', () => {
  it('writes the wanted frame from the strip of frames, after the atlas itself is uploaded', () => {
    const calls: string[] = []
    const writeTexture = vi.fn(() => calls.push('write'))
    const renderer = {
      initTexture: () => calls.push('init'),
      backend: { device: { queue: { writeTexture } }, get: () => ({ texture: 'atlas on the gpu' }) }
    }
    const data = new Uint8Array(16 * 64 * 4)
    const source = { image: { data, width: 16, height: 64 } } as any
    createAtlasFrameWriter(renderer as any).copyTextureToTexture(
      source,
      {} as any,
      new THREE.Box2(new THREE.Vector2(0, 32), new THREE.Vector2(16, 48)) as any,
      new THREE.Vector2(48, 16) as any
    )
    expect(calls).toEqual(['init', 'write'])
    expect(writeTexture).toHaveBeenCalledWith(
      { texture: 'atlas on the gpu', origin: [48, 16] },
      data,
      { offset: 32 * 64, bytesPerRow: 64, rowsPerImage: 16 },
      [16, 16]
    )
  })
})

describe('SunShadowsGPU', () => {
  function setup() {
    const calls: string[] = []
    const stream = { changes: 0 }
    const pass = { stream, prepare: () => calls.push('prepare'), cullAndFinalize: () => calls.push('cull'), dispose: () => calls.push('dispose') }
    const renderer = {
      autoClear: false,
      getRenderTarget: () => null,
      setRenderTarget: (target: unknown) => calls.push(target ? 'map' : 'canvas'),
      render: () => calls.push('draw')
    }
    const effects = new BlockEffectsGPU(atlas)
    const shadows = new SunShadowsGPU({ renderer, cullUniforms: createCullUniforms() } as any, effects, () => [pass as any])
    const update = (now: number, x = 8, section = new THREE.Vector3(0, 6, 0)) =>
      shadows.update(config({ sunShadows: 'normal' }), now, { x, y: 100, z: 8 }, section, new THREE.Vector3(8, 4, 8))
    const draws = () => calls.filter(call => call === 'draw').length
    return { calls, stream, renderer, effects, shadows, update, draws }
  }

  it('does nothing until switched on and gives the map back when switched off', () => {
    const { calls, effects, shadows, update } = setup()
    update(0)
    expect(calls).toEqual([])
    shadows.setEnabled(true)
    expect(effects.shadowMap).toBeDefined()
    shadows.setEnabled(false)
    expect(effects.shadowMap).toBeUndefined()
    expect(calls).toContain('dispose')
  })

  it('draws the map only when it is stale: not every frame, but after moving or a block change', () => {
    const { calls, stream, renderer, shadows, update, draws } = setup()
    shadows.updateTime(3000)
    shadows.setEnabled(true)
    update(10_000)
    expect(calls).toEqual(['prepare', 'cull', 'map', 'draw', 'canvas'])
    expect(renderer.autoClear).toBe(false)
    update(10_016)
    update(10_032, 9)
    expect(draws()).toBe(1)
    stream.changes++
    update(11_000, 9)
    expect(draws()).toBe(2)
    update(11_016, 40)
    expect(draws()).toBe(3)
  })

  it('has no shadows at night and draws no map', () => {
    const { effects, shadows, update, draws } = setup()
    shadows.updateTime(18_000)
    shadows.setEnabled(true)
    update(10_000)
    expect(draws()).toBe(0)
    expect(effects.uniforms.shadowParams.value.x).toBe(0)
  })

  it('a place keeps its spot in the map when the camera crosses into another section', () => {
    const { effects, shadows, update, draws } = setup()
    shadows.updateTime(3000)
    shadows.setEnabled(true)
    // the same world position (20, 90, 5), seen from two camera sections
    const place = (section: THREE.Vector3) =>
      new THREE.Vector3(20, 90, 5).sub(section.clone().multiplyScalar(16)).applyMatrix4(effects.uniforms.shadowMatrix.value)
    const first = new THREE.Vector3(0, 6, 0)
    const second = new THREE.Vector3(1, 5, 0)
    update(10_000, 15.9, first)
    const before = place(first)
    update(10_016, 16.1, second)
    expect(draws()).toBe(1)
    expect(place(second).distanceTo(before)).toBeLessThan(1e-5)
    for (const value of before.toArray()) {
      expect(value).toBeGreaterThan(0)
      expect(value).toBeLessThan(1)
    }
  })
})
