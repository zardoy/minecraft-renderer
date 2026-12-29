import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'
import { ShaderWarmup } from './shaderWarmup'

const fakeRenderer = () =>
  ({
    shadowMap: { enabled: false, type: THREE.PCFShadowMap, autoUpdate: true, needsUpdate: false },
    toneMapping: THREE.NoToneMapping,
    outputColorSpace: THREE.LinearSRGBColorSpace,
    compileAsync: vi.fn(async () => {}),
    getRenderTarget: vi.fn(() => null),
    setRenderTarget: vi.fn(),
    render: vi.fn()
  }) as unknown as THREE.WebGLRenderer & {
    compileAsync: ReturnType<typeof vi.fn>
    render: ReturnType<typeof vi.fn>
    setRenderTarget: ReturnType<typeof vi.fn>
  }

describe('ShaderWarmup', () => {
  it('compiles the first time and again only when the scene state the shaders depend on changes', () => {
    const warmup = new ShaderWarmup()
    const renderer = fakeRenderer()
    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera()

    warmup.update(renderer, scene, camera)
    warmup.update(renderer, scene, camera)
    expect(renderer.compileAsync).toHaveBeenCalledTimes(1)

    renderer.shadowMap.enabled = true
    warmup.update(renderer, scene, camera)
    expect(renderer.compileAsync).toHaveBeenCalledTimes(2)

    scene.fog = new THREE.Fog(0xffffff, 1, 100)
    warmup.update(renderer, scene, camera)
    warmup.update(renderer, scene, camera)
    expect(renderer.compileAsync).toHaveBeenCalledTimes(3)
    // compiled against the world scene (its lights and fog), not added to it
    expect(renderer.compileAsync.mock.calls[0][2]).toBe(scene)
    expect(scene.children).toHaveLength(0)
    warmup.dispose()
  })

  it('draws the warmup objects once after the compile finished, with the rest of the scene hidden', async () => {
    const warmup = new ShaderWarmup()
    const renderer = fakeRenderer()
    const scene = new THREE.Scene()
    const world = new THREE.Group()
    const light = new THREE.DirectionalLight()
    scene.add(world, light)
    const camera = new THREE.PerspectiveCamera()

    warmup.update(renderer, scene, camera)
    expect(renderer.render).not.toHaveBeenCalled()
    await Promise.resolve()
    await Promise.resolve()

    let seen: { worldVisible: boolean; lightVisible: boolean; children: number; autoUpdate: boolean } | undefined
    renderer.render.mockImplementation(() => {
      seen = { worldVisible: world.visible, lightVisible: light.visible, children: scene.children.length, autoUpdate: renderer.shadowMap.autoUpdate }
    })
    warmup.update(renderer, scene, camera)
    warmup.update(renderer, scene, camera)
    expect(renderer.render).toHaveBeenCalledTimes(1)
    expect(seen).toEqual({ worldVisible: false, lightVisible: true, children: 3, autoUpdate: false })
    // restored
    expect(world.visible).toBe(true)
    expect(scene.children).toHaveLength(2)
    expect(renderer.shadowMap.autoUpdate).toBe(true)
    expect(renderer.setRenderTarget.mock.calls.at(-1)![0]).toBe(null)
    warmup.dispose()
  })
})
