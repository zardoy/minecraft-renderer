import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadImageFromUrl } from './utils'

afterEach(() => vi.unstubAllGlobals())

describe('loadImageFromUrl', () => {
  it('names the image that could not be loaded', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 502 }))
    vi.stubGlobal('createImageBitmap', async () => {
      throw new Error('Cannot create an ImageBitmap from an empty buffer')
    })
    await expect(loadImageFromUrl('https://skins.example/a.png')).rejects.toThrow('Could not load image https://skins.example/a.png (HTTP 502, 0 bytes)')
    await expect(loadImageFromUrl(`data:image/png;base64,${'a'.repeat(5000)}`)).rejects.toSatisfy((err: Error) => err.message.length < 300)
  })
})
