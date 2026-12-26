import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { proxy } from 'valtio'
import * as THREE from 'three'
import { PageSound } from '../pageSound'

const create = () => {
  const worldView = new EventEmitter()
  const inWorldRenderingConfig = proxy({ volume: 0.5 })
  const playerStateReactive = proxy({ eyeHeight: 1.62, perspective: 'first_person' })
  const sound = new PageSound({ worldView, inWorldRenderingConfig, playerStateReactive } as any)
  /** Where a sound at this world position is for the listener: x right, y up, -z ahead. */
  const heardAt = (x: number, y: number, z: number) => {
    const source = new THREE.Object3D()
    sound.sceneOrigin.addAndTrack(source)
    source.position.set(x, y, z)
    source.parent!.updateMatrixWorld()
    const at = sound.camera.worldToLocal(source.getWorldPosition(new THREE.Vector3()))
    sound.sceneOrigin.removeAndUntrack(source)
    return at.toArray().map(v => Math.round(v * 100) / 100 + 0)
  }
  return { sound, worldView, inWorldRenderingConfig, playerStateReactive, heardAt }
}

describe('PageSound', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    vi.stubGlobal('cancelAnimationFrame', () => {})
  })
  afterEach(() => vi.unstubAllGlobals())

  it('hears from the eye, turned like the player, far from the world origin too', () => {
    const { sound, heardAt } = create()
    sound.updateCamera({ x: 1_000_000.5, y: 64, z: -2_000_000.5 }, 0, 0)
    expect(heardAt(1_000_003.5, 65.62, -2_000_000.5)).toEqual([3, 0, 0])
    // a quarter turn to the left: what was on the right is behind
    sound.updateCamera(null, Math.PI / 2, 0)
    expect(heardAt(1_000_003.5, 65.62, -2_000_000.5)).toEqual([0, 0, 3])
    // looking straight up, a sound overhead is ahead
    sound.updateCamera(null, 0, Math.PI / 2)
    expect(heardAt(1_000_000.5, 70.62, -2_000_000.5)).toEqual([0, 0, -5])
  })

  it('hears from the third-person camera: left and right swap in the front view', () => {
    const { sound, playerStateReactive, heardAt } = create()
    playerStateReactive.perspective = 'third_person_back'
    sound.updateCamera({ x: 0, y: 0, z: 0 }, 0, 0)
    expect(heardAt(3, 1.62, 0)).toEqual([3, 0, -4])
    playerStateReactive.perspective = 'third_person_front'
    sound.updateCamera(null, 0, 0)
    expect(heardAt(3, 1.62, 0)).toEqual([-3, 0, -4])
  })

  it('follows the volume and stops the sounds on a world switch, until disposed', async () => {
    const { sound, worldView, inWorldRenderingConfig } = create()
    const stopAll = vi.spyOn(sound.system, 'stopAll')
    expect(sound.system.baseVolume).toBe(0.5)
    inWorldRenderingConfig.volume = 0
    await Promise.resolve()
    expect(sound.system.baseVolume).toBe(0)
    worldView.emit('onWorldSwitch')
    expect(stopAll).toHaveBeenCalledTimes(1)

    sound.dispose()
    expect(stopAll).toHaveBeenCalledTimes(2)
    inWorldRenderingConfig.volume = 1
    worldView.emit('onWorldSwitch')
    await Promise.resolve()
    expect(sound.system.baseVolume).toBe(0)
    expect(stopAll).toHaveBeenCalledTimes(2)
  })
})
