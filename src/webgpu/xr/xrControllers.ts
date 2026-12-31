/** Controllers of a VR session: their models in the scene, their pointing rays, and their buttons and sticks as the gamepad the app's controls listen to. */

import * as THREE from 'three/webgpu'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { XRControllerModelFactory } from 'three/examples/jsm/webxr/XRControllerModelFactory.js'
import { remapAxes, remapButtons } from '../../three/world/vrGamepad'

/** Past the four real gamepads. */
const VIRTUAL_GAMEPAD_INDEX = 4

type Hand = { source: XRInputSource; grip: THREE.Group; ray: THREE.Object3D | undefined }

const SELECT_EVENTS = ['selectstart', 'selectend'] as const

function setPose(object: THREE.Object3D, pose: XRPose): void {
  object.matrix.fromArray(pose.transform.matrix)
  object.matrixWorldNeedsUpdate = true
  // whoever points with it does so before the scene is drawn
  object.updateWorldMatrix(true, false)
}

/** Where a controller points, sends the events three's controller objects send (`VrUiPanel` listens to them). */
function createRay(): THREE.Object3D {
  const ray = new THREE.Object3D()
  ray.matrixAutoUpdate = false
  return ray
}

export class XrControllers {
  /** One for each of the two controllers, for the whole session: which one it is follows from what is connected. */
  readonly rays = [createRay(), createRay()]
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
    for (const type of SELECT_EVENTS) session.addEventListener(type, this.select)
  }

  /** Takes in what is connected already; after that it follows by itself. Call once `rays` has its listeners. */
  start(): void {
    this.sync()
  }

  private readonly select = (event: XRInputSourceEvent): void => {
    this.hands.get(event.inputSource)?.ray?.dispatchEvent({ type: event.type } as any)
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
    const taken = [...this.hands.values()].map(hand => hand.ray)
    const ray = this.rays.find(free => !taken.includes(free))
    this.hands.set(source, { source, grip, ray })
    this.parent.add(grip)
    // what three's own controller objects send: the model loads by it
    grip.dispatchEvent({ type: 'connected', data: source } as any)
    ray?.dispatchEvent({ type: 'connected', data: source } as any)
  }

  private remove(source: XRInputSource): void {
    const hand = this.hands.get(source)
    if (!hand) return
    this.hands.delete(source)
    hand.grip.dispatchEvent({ type: 'disconnected', data: source } as any)
    hand.ray?.dispatchEvent({ type: 'disconnected', data: source } as any)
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
    for (const { source, grip, ray } of this.hands.values()) {
      const pose = source.gripSpace && frame.getPose(source.gripSpace, this.space)
      grip.visible = !!pose
      if (pose) setPose(grip, pose)
      const pointing = ray && frame.getPose(source.targetRaySpace, this.space)
      if (pointing) setPose(ray, pointing)
    }
  }

  dispose(): void {
    this.session.removeEventListener('inputsourceschange', this.sync)
    for (const type of SELECT_EVENTS) this.session.removeEventListener(type, this.select)
    for (const source of [...this.hands.keys()]) this.remove(source)
    this.announce()
    // someone may have put their own over it since
    if (navigator.getGamepads === this.patchedGetGamepads) navigator.getGamepads = this.getRealGamepads
  }
}
