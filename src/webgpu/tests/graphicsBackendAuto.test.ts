import { afterEach, expect, test, vi } from 'vitest'

const support = { supported: true, isFallbackAdapter: false, adapterInfo: { vendor: 'test', architecture: 'gpu' } }
vi.mock('../capabilities', () => ({ detectWebGpuSupport: async () => support }))
vi.mock('../graphicsBackendWebGPU', () => ({ createGraphicsBackendWebGPU: vi.fn() }))
vi.mock('../../three/graphicsBackendSingleThread', () => ({ default: vi.fn() }))

import { resolveAutoBackend } from '../graphicsBackendAuto'

afterEach(() => vi.unstubAllGlobals())

const resolveWith = async (userAgent: string) => {
  vi.stubGlobal('navigator', { userAgent })
  return (await resolveAutoBackend()).backend
}

test('headset browsers get WebGL, the only one with VR; phones and desktops get WebGPU', async () => {
  expect(await resolveWith('Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 OculusBrowser/38.0 Chrome/136.0 VR Safari/537.36')).toBe('threejs')
  expect(await resolveWith('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/159.0 Mobile Safari/537.36')).toBe('webgpu')
  expect(await resolveWith('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0 Safari/537.36')).toBe('webgpu')
})
