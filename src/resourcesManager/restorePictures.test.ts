import { describe, expect, it, vi } from 'vitest'
import * as utils from '../lib/utils'
import { loadBlockAnimationAssets } from '../three/blockAnimationsAssets'
import { loadTexture } from '../three/threeJsUtils'
import { ResourcesManager } from './resourcesManager'

vi.mock('../lib/utils', async original => ({
  ...(await original<typeof import('../lib/utils')>()),
  loadImageFromUrl: vi.fn(async () => ({ width: 1, height: 1 }) as ImageBitmap)
}))

describe('ResourcesManager.restorePictures', () => {
  it('reads kept pictures again: they are empty after the graphics process crashed', async () => {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = () => ({ drawImage() {} })
      }
    )
    const load = vi.mocked(utils.loadImageFromUrl)
    const use = async () => {
      await loadBlockAnimationAssets()
      await loadTexture('chest.png', () => {})
    }
    await use()
    await use()
    expect(load).toHaveBeenCalledTimes(2)

    const manager = new ResourcesManager()
    const update = vi.spyOn(manager, 'updateAssetsData').mockResolvedValue()
    await manager.restorePictures()
    expect(update).not.toHaveBeenCalled() // nothing loaded yet
    manager.currentConfig = { version: '1.21.4' }
    await manager.restorePictures()
    expect(update).toHaveBeenCalledTimes(1)

    await use()
    expect(load).toHaveBeenCalledTimes(4)
    vi.unstubAllGlobals()
  })
})
