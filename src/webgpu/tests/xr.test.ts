import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three/webgpu'
import { DEFAULT_EYE_SCALE, eyeScale, layerFormats, reverseDepthProjection } from '../xr/xrMath'
import { hasWebGpuXr, openHeadset, wantsXrAdapter, type XrEye } from '../xr/xrSource'
import { createEyeCamera, EyeRenderer, placeEyeCamera, placeHead } from '../xr/eyeRenderer'
import { vrOffer } from '../xr/vrOffer'
import { XrControllers } from '../xr/xrControllers'
import { remapAxes, remapButtons } from '../../three/world/vrGamepad'

// it loads its models from the network
vi.mock('three/examples/jsm/webxr/XRControllerModelFactory.js', async () => {
  const { Object3D } = await import('three')
  return {
    XRControllerModelFactory: class {
      createControllerModel = () => new Object3D()
    }
  }
})

describe('reverseDepthProjection', () => {
  const near = 0.1
  const far = 1000
  const depthAt = (matrix: number[], z: number) => new THREE.Vector3(0.3, -0.2, z).applyMatrix4(new THREE.Matrix4().fromArray(matrix))

  it('puts the near plane at 1 and the far plane at 0, and moves nothing sideways', () => {
    // off centre, like the eye of a headset
    const usual = new THREE.Matrix4().makePerspective(-0.12, 0.08, 0.1, -0.11, near, far, THREE.WebGPUCoordinateSystem).toArray()
    const reversed = reverseDepthProjection(usual)
    expect(depthAt(usual, -near).z).toBeCloseTo(0)
    expect(depthAt(reversed, -near).z).toBeCloseTo(1)
    expect(depthAt(reversed, -far).z).toBeCloseTo(0)
    expect(depthAt(reversed, -5).x).toBeCloseTo(depthAt(usual, -5).x)
    expect(depthAt(reversed, -5).y).toBeCloseTo(depthAt(usual, -5).y)
  })

  it('is what three makes for its own reversed depth buffer', () => {
    const make = (reversed: boolean) =>
      new THREE.Matrix4().makePerspective(-0.12, 0.08, 0.1, -0.11, near, far, THREE.WebGPUCoordinateSystem, reversed).toArray()
    const ours = reverseDepthProjection(make(false))
    for (const [i, value] of make(true).entries()) expect(ours[i]).toBeCloseTo(value, 5)
  })
})

describe('eye settings', () => {
  it('keeps the scale between a quarter and the whole resolution', () => {
    expect([undefined, 'x', 0, null].map(eyeScale)).toEqual([DEFAULT_EYE_SCALE, DEFAULT_EYE_SCALE, DEFAULT_EYE_SCALE, DEFAULT_EYE_SCALE])
    expect(['0.5', 0.1, 3].map(eyeScale)).toEqual([0.5, 0.25, 1])
  })

  it('tries the format of the canvas first and none twice', () => {
    expect(layerFormats('rgba8unorm', 'rgba8unorm-srgb')).toEqual(['rgba8unorm', 'rgba8unorm-srgb'])
    expect(layerFormats('bgra8unorm', 'bgra8unorm')).toEqual(['bgra8unorm'])
  })
})

describe('openHeadset', () => {
  afterEach(() => vi.unstubAllGlobals())

  function fakeHeadset(accepts: (format: string) => boolean) {
    const ended: Array<() => void> = []
    const session = {
      updateRenderState: vi.fn(),
      requestReferenceSpace: vi.fn(async () => 'space'),
      requestAnimationFrame: vi.fn(),
      addEventListener: (_: string, listener: () => void) => ended.push(listener),
      end: vi.fn(async () => {
        for (const listener of ended) listener()
      })
    }
    const requestSession = vi.fn(async (..._: unknown[]) => session)
    const createProjectionLayer = vi.fn(({ colorFormat }: { colorFormat: string; scaleFactor: number }) => {
      if (!accepts(colorFormat)) throw new Error('not this one')
      return { colorFormat }
    })
    vi.stubGlobal('navigator', { xr: { requestSession } })
    vi.stubGlobal(
      'XRGPUBinding',
      class {
        nativeProjectionScaleFactor = 2
        getPreferredColorFormat = () => 'rgba8unorm-srgb'
        createProjectionLayer = createProjectionLayer
      }
    )
    return { session, requestSession, createProjectionLayer }
  }
  const options = { scale: 0.5, near: 0.1, far: 1000 }

  it('asks for the webgpu feature, without which the binding refuses the session', async () => {
    const { requestSession, createProjectionLayer } = fakeHeadset(() => true)
    expect(hasWebGpuXr()).toBe(true)
    const source = await openHeadset({}, 'rgba8unorm', options)
    expect(requestSession).toHaveBeenCalledWith('immersive-vr', { requiredFeatures: ['webgpu'] })
    expect(createProjectionLayer).toHaveBeenCalledWith({ colorFormat: 'rgba8unorm', scaleFactor: 1 })
    expect(source.format).toBe('rgba8unorm')
  })

  it('falls back to the format the headset prefers', async () => {
    fakeHeadset(format => format.endsWith('-srgb'))
    expect((await openHeadset({}, 'bgra8unorm', options)).format).toBe('rgba8unorm-srgb')
  })

  it('leaves no empty session behind when nothing works', async () => {
    const { session } = fakeHeadset(() => false)
    await expect(openHeadset({}, 'bgra8unorm', options)).rejects.toThrow('none of the image formats')
    expect(session.end).toHaveBeenCalledOnce()
  })
})

const usualProjection = () => new THREE.Matrix4().makePerspective(-0.12, 0.08, 0.1, -0.11, 0.1, 1000, THREE.WebGPUCoordinateSystem).toArray()
const poseAt = (x: number, y = 0, z = 0) => new THREE.Matrix4().makeTranslation(x, y, z).toArray()

describe('eye cameras', () => {
  it('stand where the player is, turned with the player', () => {
    const camera = createEyeCamera(0.1, 1000)
    const space = new THREE.Matrix4().makeRotationY(Math.PI / 2).setPosition(10, 20, 30)
    placeEyeCamera(camera, { pose: poseAt(0.03), projection: usualProjection() }, space)
    const at = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
    expect(at.toArray().map(v => +v.toFixed(3))).toEqual([10, 20, 29.97])
    expect(at.applyMatrix4(camera.matrixWorldInverse).length()).toBeCloseTo(0)
  })

  it('keep the projection of the headset when three and the frame prepare them', () => {
    const camera = createEyeCamera(0.1, 1000)
    placeEyeCamera(camera, { pose: poseAt(1), projection: usualProjection() }, new THREE.Matrix4())
    const projection = camera.projectionMatrix.toArray()
    const world = camera.matrixWorld.toArray()
    const renderer = { xr: { enabled: false }, reversedDepthBuffer: true, coordinateSystem: THREE.WebGPUCoordinateSystem }
    const updateCamera = (THREE.WebGPURenderer.prototype as any)._updateCamera
    expect(updateCamera).toBeTypeOf('function')
    updateCamera.call(renderer, camera, true)
    camera.updateWorldMatrix(true, false)
    expect(camera.projectionMatrix.toArray()).toEqual(projection)
    expect(camera.matrixWorld.toArray()).toEqual(world)
  })

  it('put the head between the eyes', () => {
    const head = new THREE.Object3D()
    placeHead(head, [{ pose: poseAt(-0.03, 0.1, 0.2) }, { pose: poseAt(0.03, 0.1, 0.2) }])
    expect(head.position.toArray().map(v => +v.toFixed(3))).toEqual([0, 0.1, 0.2])
  })
})

describe('EyeRenderer', () => {
  function setup(format = 'rgba8unorm') {
    const log: string[] = []
    const pass = {
      setViewport: (...args: number[]) => log.push(`copy to ${args.slice(0, 4).join(',')}`),
      setPipeline() {},
      setBindGroup() {},
      draw() {},
      end() {}
    }
    const device = {
      createShaderModule: () => ({}),
      createRenderPipeline: vi.fn((_: any) => ({ getBindGroupLayout: () => ({}) })),
      createSampler: () => ({}),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: () => ({
        beginRenderPass: ({ colorAttachments: [{ view, loadOp }] }: any) => {
          log.push(`${loadOp} ${view}`)
          return pass
        },
        finish: () => ({})
      }),
      queue: { submit() {} }
    }
    let bound: THREE.RenderTarget | null = null
    const gpuTexture = { createView: () => ({}) }
    const renderer = {
      backend: { device, get: () => ({ texture: gpuTexture }) },
      getRenderTarget: () => bound,
      setRenderTarget: (target: THREE.RenderTarget | null) => {
        bound = target
      }
    }
    const renderFrame = vi.fn((_: unknown, camera: THREE.PerspectiveCamera) => {
      const { width, height, viewport, depthTexture } = bound!
      // three gives a depth texture the size of its target before every draw, but only if it belongs to that target
      const depth = (depthTexture as any).renderTarget === bound ? 'own' : 'foreign'
      log.push(`draw x=${camera.matrixWorld.elements[12]!.toFixed(2)} ${width}x${height} ${depth} depth, viewport ${viewport.z}x${viewport.w}`)
    })
    const world = {
      documentRenderer: { renderer, camera: new THREE.PerspectiveCamera(), renderFrame },
      camera: new THREE.PerspectiveCamera(),
      cameraContainer: new THREE.Object3D(),
      waypoints: { render: vi.fn() }
    }
    return { log, device, renderer, renderFrame, eyes: new EyeRenderer(world as any, format) }
  }
  const eye = (x: number, viewport: XrEye['viewport'], view: string): XrEye => ({ pose: poseAt(x), projection: usualProjection(), viewport, view })

  it('draws at the size of the eye when it is only a part of its texture, colour and depth alike (else WebGPU drops the eye: stripes)', () => {
    const { eyes, log, renderer } = setup()
    // the layer's textures are 1680x1760 here, a scale factor makes the eyes smaller
    eyes.draw([eye(-0.03, { x: 0, y: 0, width: 1260, height: 1320 }, 'left'), eye(0.03, { x: 0, y: 0, width: 1260, height: 1320 }, 'right')])
    expect(log).toEqual([
      'draw x=-0.03 1260x1320 own depth, viewport 1260x1320',
      'load left',
      'copy to 0,0,1260,1320',
      'draw x=0.03 1260x1320 own depth, viewport 1260x1320',
      'load right',
      'copy to 0,0,1260,1320'
    ])
    expect(renderer.getRenderTarget()).toBeNull()
  })

  it('puts the eyes next to each other when they share one texture', () => {
    const { eyes, log } = setup()
    eyes.draw([eye(-0.03, { x: 0, y: 0, width: 800, height: 900 }, 'both'), eye(0.03, { x: 800, y: 0, width: 800, height: 900 }, 'both')])
    expect(log.filter(line => line.startsWith('copy'))).toEqual(['copy to 0,0,800,900', 'copy to 800,0,800,900'])
  })

  it('hands linear colours to an sRGB layer, which encodes them itself', () => {
    const linearize = (format: string) => (setup(format).device.createRenderPipeline.mock.calls[0]![0] as any).fragment.constants.linearize
    expect([linearize('rgba8unorm-srgb'), linearize('bgra8unorm')]).toEqual([1, 0])
  })

  it('gives the screen back when an eye fails', () => {
    const { eyes, renderFrame, renderer } = setup()
    renderFrame.mockImplementation(() => {
      throw new Error('lost')
    })
    expect(() => eyes.draw([eye(0, { x: 0, y: 0, width: 8, height: 8 }, 'left')])).toThrow('lost')
    expect(renderer.getRenderTarget()).toBeNull()
  })
})

describe('vrOffer', () => {
  const xr = (supported: boolean) => ({ isSessionSupported: async () => supported })
  const PHONE = 'Mozilla/5.0 (Linux; Android 14) Chrome/157'
  const QUEST = 'Mozilla/5.0 (X11; Linux x86_64; Quest 3) OculusBrowser/156 Android'
  const PC = 'Mozilla/5.0 (Windows NT 10.0) Chrome/157'

  it('offers VR where WebGPU can draw it, and names the way out where only WebGL can', async () => {
    expect(await vrOffer({ userAgent: QUEST, xr: xr(true) }, true)).toBe('enter')
    expect(await vrOffer({ userAgent: QUEST, xr: xr(true) }, false)).toBe('needs-webgl')
    expect(await vrOffer({ userAgent: PC, xr: xr(true) }, false)).toBe('needs-webgl')
  })

  it('stays away without a headset, on phones that only claim to have one too', async () => {
    expect(await vrOffer({ userAgent: PHONE, xr: xr(true) }, false)).toBe('none')
    expect(await vrOffer({ userAgent: PC, xr: xr(false) }, true)).toBe('none')
    expect(await vrOffer({ userAgent: PC }, false)).toBe('none')
    expect(await vrOffer({ userAgent: PC, xr: { isSessionSupported: async () => Promise.reject(new Error('blocked')) } }, true)).toBe('none')
  })
})

describe('headset controllers as a gamepad', () => {
  it('put the left stick first, and the buttons where a standard gamepad has them', () => {
    expect(remapAxes([0, 0, 0.3, 0.4], [0, 0, 0.1, 0.2])).toEqual([0.1, 0.2, 0.3, 0.4])
    const names = (side: string) => ['trigger', 'squeeze', 'touchpad', 'stick', 'lower', 'upper'].map(name => `${side} ${name}`)
    const buttons = remapButtons(names('right'), names('left'))
    // standard mapping: 0 = A, 2 = X, 6 and 7 = triggers, 9 = Start (the pause menu)
    expect([buttons[0], buttons[2], buttons[6], buttons[7], buttons[9]]).toEqual(['right lower', 'left lower', 'left trigger', 'right trigger', 'left upper'])
  })
})

describe('wantsXrAdapter', () => {
  afterEach(() => vi.unstubAllGlobals())
  const browser = (headset: boolean, adapter: () => unknown) => {
    const requestAdapter = vi.fn(async () => adapter())
    vi.stubGlobal('navigator', { xr: { isSessionSupported: async () => headset }, gpu: { requestAdapter } })
    vi.stubGlobal('XRGPUBinding', class {})
    return requestAdapter
  }

  it('is only true with a headset and a graphics card for it, so nothing changes for everyone else', async () => {
    const adapter = browser(false, () => ({}))
    expect(await wantsXrAdapter()).toBe(false)
    expect(adapter).not.toHaveBeenCalled()
    browser(true, () => null)
    expect(await wantsXrAdapter()).toBe(false)
    browser(true, () => {
      throw new Error('no')
    })
    expect(await wantsXrAdapter()).toBe(false)
    browser(true, () => ({}))
    expect(await wantsXrAdapter()).toBe(true)
    vi.stubGlobal('XRGPUBinding', undefined)
    expect(await wantsXrAdapter()).toBe(false)
  })
})

describe('XrControllers', () => {
  afterEach(() => vi.unstubAllGlobals())

  function setup() {
    const getGamepads = () => [null]
    const page = { getGamepads }
    vi.stubGlobal('navigator', page)
    const heard: string[] = []
    vi.stubGlobal('dispatchEvent', (event: Event) => heard.push(event.type))
    const source = (handedness: string) => ({ handedness, gamepad: { axes: [0, 0, 0, 0], buttons: [] }, targetRaySpace: handedness, gripSpace: handedness })
    const session = new EventTarget() as EventTarget & { inputSources: Array<ReturnType<typeof source>> }
    session.inputSources = []
    const parent = new THREE.Object3D()
    const controllers = new XrControllers(session as any, 'space' as any, parent)
    const connect = (...sources: Array<ReturnType<typeof source>>) => {
      session.inputSources = sources
      session.dispatchEvent(new Event('inputsourceschange'))
    }
    return { getGamepads, page, heard, source, session, parent, controllers, connect }
  }

  it('is one gamepad for the app once both controllers are there, and is gone with either', () => {
    const { heard, source, connect, page } = setup()
    const [left, right] = [source('left'), source('right')]
    connect(left)
    expect(heard).toEqual([])
    connect(left, right)
    expect(page.getGamepads()).toHaveLength(2)
    connect(right)
    expect(heard).toEqual(['gamepadconnected', 'gamepaddisconnected'])
    expect(page.getGamepads()).toHaveLength(1)
  })

  it('sends a trigger to the ray of its own controller, also after the other one was reconnected', () => {
    const { controllers, source, connect, session } = setup()
    const pressed: number[] = []
    for (const [i, ray] of controllers.rays.entries()) (ray as any).addEventListener('selectstart', () => pressed.push(i))
    const [left, right] = [source('left'), source('right')]
    connect(left, right)
    connect(right)
    connect(right, source('left'))
    for (const inputSource of session.inputSources)
      session.dispatchEvent(Object.assign(new Event('selectstart') as object, { inputSource }) as unknown as Event)
    expect(pressed).toEqual([1, 0])
  })

  it('puts the grips where the headset says, turned with the player, and leaves nothing behind', () => {
    const { controllers, source, connect, parent, page, getGamepads } = setup()
    parent.position.set(10, 0, 0)
    connect(source('left'), source('right'))
    controllers.update({ getPose: () => ({ transform: { matrix: poseAt(1) } }) } as any)
    expect(new THREE.Vector3().setFromMatrixPosition(parent.children[0]!.matrixWorld).x).toBe(11)
    controllers.dispose()
    expect(parent.children).toHaveLength(0)
    expect(page.getGamepads).toBe(getGamepads)
  })
})
