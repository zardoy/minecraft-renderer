import * as THREE from 'three'

/**
 * Browsers keep the sound of a page off until the player taps or presses something ("suspended"), and iOS turns it off again for a call or
 * another app ("interrupted"). The clock of the sound stands still then, which three.js does not expect.
 */

/** What counts as the player doing something, in every browser. */
const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'] as const

/** Asks for sound again on every tap or key while it is off. Returns how to stop. Safari never turns it on by itself outside of one. */
export function unlockOnGesture(context: BaseAudioContext, target: EventTarget | undefined = globalThis.window): () => void {
  const resume = () => {
    if (context.state !== 'running' && context.state !== 'closed') (context as AudioContext).resume().catch(() => {})
  }
  for (const gesture of GESTURES) target?.addEventListener(gesture, resume, { capture: true, passive: true })
  return () => {
    for (const gesture of GESTURES) target?.removeEventListener(gesture, resume, { capture: true })
  }
}

/**
 * three.js tells the browser where the listener and every sound are on each frame, as changes for the next moment of the sound's clock.
 * While that clock stands still the changes wait in a list that only gets longer, and adding one takes longer and longer: 16 minutes after
 * joining on an iPad nobody had tapped it was 48 of the 57 ms of a frame.
 */
export function moveOnlyWhileHeard(audio: THREE.Object3D & { context: BaseAudioContext }): void {
  const { updateMatrixWorld } = audio
  audio.updateMatrixWorld = function (force?: boolean) {
    const update = this.context.state === 'running' ? updateMatrixWorld : THREE.Object3D.prototype.updateMatrixWorld
    update.call(this, force)
  }
}
