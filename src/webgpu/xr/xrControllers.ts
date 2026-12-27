/** Controllers of a VR session: their models in the scene, and their buttons and sticks as the gamepad the app's controls listen to. */

import * as THREE from 'three/webgpu'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { XRControllerModelFactory } from 'three/examples/jsm/webxr/XRControllerModelFactory.js'
import { remapAxes, remapButtons } from '../../three/world/vrGamepad'

/** Past the four real gamepads. */
const VIRTUAL_GAMEPAD_INDEX = 4

type Hand = { source: XRInputSource; grip: THREE.Group }

export class XrControllers {
  private readonly hands = new Map<XRInputSource, Hand>()
  private readonly modelFactory = new XRControllerModelFactory(new GLTFLoader())
  private readonly getRealGamepads = navigator.getGamepads
  private readonly patchedGetGamepads: typeof navigator.getGamepads
  private announced: Record<string, unknown> | undefined

  constructor(
    private readonly session: XRSession,
    private readonly space: XRReferenceSpace,
    /** What moves with the player: the headset's space. */
    private readonly parent: THREE.Object3D
  ) {
    this.patchedGetGamepads = () => {
      const real = this.getRealGamepads.call(navigator)
      const gamepad = this.gamepad()
      return gamepad ? ([...real, gamepad] as unknown as ReturnType<typeof navigator.getGamepads>) : real
    }
    navigator.getGamepads = this.patchedGetGamepads
    session.addEventListener('inputsourceschange', this.sync)
    this.sync()
  }

  private source(handedness: XRHandedness): XRInputSource | undefined {
    return [...this.hands.keys()].find(source => source.handedness === handedness && source.gamepad)
  }

  private gamepad(): Record<string, unknown> | undefined {
    const left = this.source('left')?.gamepad
    const right = this.source('right')?.gamepad
    if (!left || !right) return undefined
    return {
      axes: remapAxes(right.axes, left.axes),
      buttons: remapButtons(right.buttons as GamepadButton[], left.buttons as GamepadButton[]),
      connected: true,
      mapping: 'standard',
      id: '',
      index: VIRTUAL_GAMEPAD_INDEX
    }
  }

  private readonly sync = (): void => {
    const current = new Set(this.session.inputSources)
    for (const source of this.hands.keys()) if (!current.has(source)) this.remove(source)
    for (const source of current) if (!this.hands.has(source)) this.add(source)
    this.announce()
  }

  private add(source: XRInputSource): void {
    const grip = new THREE.Group()
    grip.matrixAutoUpdate = false
    grip.visible = false
    grip.add(this.modelFactory.createControllerModel(grip as any))
    this.hands.set(source, { source, grip })
    this.parent.add(grip)
    // what three's own controller objects send: the model loads by it
    grip.dispatchEvent({ type: 'connected', data: source } as any)
  }

  private remove(source: XRInputSource): void {
    const hand = this.hands.get(source)
    if (!hand) return
    this.hands.delete(source)
    hand.grip.dispatchEvent({ type: 'disconnected', data: source } as any)
    this.parent.remove(hand.grip)
  }

  /** Tells the app's controls that a gamepad is there or gone. */
  private announce(): void {
    const gamepad = this.gamepad()
    if (!!gamepad === !!this.announced) return
    const event: any = new Event(gamepad ? 'gamepadconnected' : 'gamepaddisconnected')
    event.gamepad = gamepad ?? this.announced
    this.announced = gamepad
    globalThis.dispatchEvent(event)
  }

  /** Once per VR frame. */
  update(frame: XRFrame): void {
    for (const { source, grip } of this.hands.values()) {
      const pose = source.gripSpace && frame.getPose(source.gripSpace, this.space)
      grip.visible = !!pose
      if (pose) grip.matrix.fromArray(pose.transform.matrix)
    }
  }

  dispose(): void {
    this.session.removeEventListener('inputsourceschange', this.sync)
    for (const source of [...this.hands.keys()]) this.remove(source)
    this.announce()
    // someone may have put their own over it since
    if (navigator.getGamepads === this.patchedGetGamepads) navigator.getGamepads = this.getRealGamepads
  }
}
