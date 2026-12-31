import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

const view = (name: string) =>
  class {
    name = name
    scene = new THREE.Scene()
    camera = new THREE.PerspectiveCamera()
    async init() {}
    update() {}
    dispose() {}
  }
vi.mock('../../three/menuBackground/v2', () => ({ V2MenuBackground: view('v2') }))
vi.mock('../../three/menuBackground/classic', () => ({ ClassicMenuBackground: view('classic') }))
vi.mock('./worldBlocks', () => ({ WorldBlocksMenuBackground: view('worldBlocks') }))

const { MenuBackgroundRenderer } = await import('./renderer')

describe('menu background on WebGL', () => {
  it.each([
    ['classic', 'classic'],
    ['v2', 'v2'],
    ['worldBlocks', 'worldBlocks'],
    // only drawn with WebGPU
    ['tunnel', 'v2'],
    ['tunnelCalm', 'v2']
  ] as const)('%s shows %s', async (mode, shown) => {
    const renderer = new MenuBackgroundRenderer({ renderer: { setClearColor() {}, render() {} } } as any, {} as any, { mode })
    await renderer.start({ mode })
    expect((renderer as any).active.name).toBe(shown)
  })
})
