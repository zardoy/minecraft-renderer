import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'

import { moveOnlyWhileHeard, unlockOnGesture } from '../browserSoundLock'

describe('moveOnlyWhileHeard', () => {
  it('tells the browser the place only while the sound is on, the place itself stays right', () => {
    const told = vi.fn()
    class Sound extends THREE.Object3D {
      context = { state: 'suspended' } as { state: AudioContextState } & BaseAudioContext
      override updateMatrixWorld(force?: boolean) {
        super.updateMatrixWorld(force)
        told(this.matrixWorld.elements[12])
      }
    }
    const sound = new Sound()
    moveOnlyWhileHeard(sound)
    sound.position.x = 5
    sound.updateMatrixWorld()
    expect(told).not.toHaveBeenCalled()
    expect(sound.matrixWorld.elements[12]).toBe(5)

    sound.context.state = 'running'
    sound.position.x = 7
    sound.updateMatrixWorld()
    expect(told).toHaveBeenCalledWith(7)
  })
})

describe('unlockOnGesture', () => {
  it('asks for sound on every gesture while it is off, until it is stopped', () => {
    const window = new EventTarget()
    const context = { state: 'suspended', resume: vi.fn(async () => {}) }
    const stop = unlockOnGesture(context as any, window)
    expect(context.resume).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('touchend'))
    expect(context.resume).toHaveBeenCalledTimes(1)
    context.state = 'running'
    window.dispatchEvent(new Event('keydown'))
    expect(context.resume).toHaveBeenCalledTimes(1)
    // a phone call
    context.state = 'interrupted'
    window.dispatchEvent(new Event('click'))
    expect(context.resume).toHaveBeenCalledTimes(2)
    stop()
    window.dispatchEvent(new Event('click'))
    expect(context.resume).toHaveBeenCalledTimes(2)
  })
})
