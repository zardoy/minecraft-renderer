/**
 * Where the eyes of a VR frame come from: a headset (WebXR with the WebGPU binding), or a stand-in on a desktop screen that shows two
 * eyes side by side, to see the stereo without a headset.
 *
 * The session is run here and not by three's XRManager: that one leaves a headset's projection as it is with a reversed depth buffer
 * (three 0.188, `Renderer._updateCamera`), draws at the headset's full resolution only, and its cameras are not known before the draw,
 * where our culling needs them.
 */

import { eyeScale, layerFormats } from './xrMath'

/** WebGPU objects, untyped: apps compile this from source and may not have `@webgpu/types`. */
type Gpu = any

export type XrViewport = { x: number; y: number; width: number; height: number }

export type XrEye = {
  /** From the eye to the headset's space (column major). */
  pose: ArrayLike<number>
  /** Usual depth, 0 near to 1 far. */
  projection: ArrayLike<number>
  /** The part of the texture that is this eye. With a scale factor it can be smaller than the texture. */
  viewport: XrViewport
  /** View of this eye's layer. Only valid in the frame it was asked for. */
  view: Gpu
}

export type XrFrameCallback = (time: number, frame: XRFrame | undefined) => void

export interface XrSource {
  readonly format: string
  /** What the report after a session shows. */
  readonly description: string
  readonly session: XRSession | undefined
  readonly space: XRReferenceSpace | undefined
  requestFrame(callback: XrFrameCallback): void
  /** Empty while the headset has no pose (tracking lost). */
  eyes(frame: XRFrame | undefined): XrEye[]
  /** After both eyes are drawn. */
  present(): void
  /** Asks for the end; `onEnd` follows. */
  end(): void
  onEnd?: () => void
}

const bindingClass = (): Gpu => (globalThis as any).XRGPUBinding

/** The browser can draw a WebXR session with WebGPU. Says nothing about a headset being there. */
export const hasWebGpuXr = (): boolean => typeof navigator !== 'undefined' && 'xr' in navigator && bindingClass() !== undefined

/**
 * Whether to ask for a graphics card that can draw into the headset, which is decided when the renderer starts. Only with a headset
 * there: on a computer with two cards it can be the other one, and a browser may answer with none at all.
 */
export async function wantsXrAdapter(): Promise<boolean> {
  if (!hasWebGpuXr()) return false
  try {
    if (!(await navigator.xr!.isSessionSupported('immersive-vr'))) return false
    // with the options three uses
    return !!(await (navigator as any).gpu.requestAdapter({ featureLevel: 'compatibility', xrCompatible: true }))
  } catch {
    return false
  }
}

/** A headset session. Has to be called from a click. */
export async function openHeadset(device: Gpu, canvasFormat: string, options: { scale?: unknown; near: number; far: number }): Promise<XrSource> {
  const session = await navigator.xr!.requestSession('immersive-vr', { requiredFeatures: ['webgpu'] })
  try {
    const Binding = bindingClass()
    const binding = new Binding(session, device)
    const scaleFactor = eyeScale(options.scale) * (binding.nativeProjectionScaleFactor ?? 1)
    let layer: Gpu
    let format = ''
    const refused: string[] = []
    for (const colorFormat of layerFormats(canvasFormat, binding.getPreferredColorFormat())) {
      try {
        layer = binding.createProjectionLayer({ colorFormat, scaleFactor })
        format = colorFormat
        break
      } catch (err: any) {
        refused.push(`${colorFormat}: ${err?.message ?? err}`)
      }
    }
    if (!layer) throw new Error(`the headset takes none of the image formats (${refused.join('; ')})`)
    void session.updateRenderState({ layers: [layer], depthNear: options.near, depthFar: options.far })
    // the origin is where the head was when the session started: the player's eyes
    const space = await session.requestReferenceSpace('local')

    const source: XrSource = {
      format,
      description: `${format}, scale ${scaleFactor.toFixed(2)}${refused.length ? `, refused ${refused.join('; ')}` : ''}`,
      session,
      space,
      requestFrame(callback) {
        session.requestAnimationFrame(callback)
      },
      eyes(frame) {
        const pose = frame?.getViewerPose(space)
        if (!pose) return []
        return pose.views.map(view => {
          const image = binding.getViewSubImage(layer, view)
          return {
            pose: view.transform.matrix,
            projection: view.projectionMatrix,
            viewport: image.viewport,
            view: image.colorTexture.createView(image.getViewDescriptor())
          }
        })
      },
      present() {},
      end() {
        void session.end().catch(() => {})
      }
    }
    session.addEventListener('end', () => source.onEnd?.())
    return source
  } catch (err) {
    // else the player stays in an empty session
    await session.end().catch(() => {})
    throw err
  }
}

const STAND_IN_SHADER = /* wgsl */ `
@group(0) @binding(0) var eyes: texture_2d_array<f32>;
struct Out { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> Out {
  let xy = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return Out(vec4f(xy * 2.0 - 1.0, 0.0, 1.0), vec2f(xy.x, 1.0 - xy.y));
}
override share: f32 = 1.0;
@fragment fn fragmentMain(in: Out) -> @location(0) vec4f {
  let right = in.uv.x >= 0.5;
  let place = vec2f(fract(in.uv.x * 2.0), in.uv.y) * share * vec2f(textureDimensions(eyes));
  return textureLoad(eyes, vec2u(place), select(0, 1, right), 0);
}
`
const RENDER_ATTACHMENT = 0x10
const TEXTURE_BINDING = 0x4
/** Half the usual distance between two eyes, meters. */
const EYE_OFFSET = 0.032

/** Two eyes side by side on the canvas, a head that looks around a little. An eye is only a part of its texture, as on a headset. */
export function openStandIn(device: Gpu, context: Gpu, format: string, options: { scale?: unknown; near: number; far: number }): XrSource {
  const canvas = context.canvas as { width: number; height: number }
  const width = Math.max(1, Math.floor(canvas.width / 2))
  const height = Math.max(1, canvas.height)
  const share = eyeScale(options.scale)
  const viewport = { x: 0, y: 0, width: Math.floor(width * share), height: Math.floor(height * share) }
  const texture = device.createTexture({ label: 'vr stand-in', size: [width, height, 2], format, usage: RENDER_ATTACHMENT | TEXTURE_BINDING })
  const module = device.createShaderModule({ label: 'vr stand-in', code: STAND_IN_SHADER })
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module },
    fragment: { module, constants: { share }, targets: [{ format }] }
  })
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: texture.createView({ dimension: '2d-array' }) }]
  })
  const { near, far } = options
  // 90 degrees up and down
  const projection = [height / width, 0, 0, 0, 0, 1, 0, 0, 0, 0, far / (near - far), -1, 0, 0, (near * far) / (near - far), 0]
  const start = performance.now()
  let request: number | undefined

  const source: XrSource = {
    format,
    description: `desktop stand-in, ${format}, eyes ${viewport.width}x${viewport.height} of ${width}x${height}`,
    session: undefined,
    space: undefined,
    requestFrame(callback) {
      request = requestAnimationFrame(time => callback(time, undefined))
    },
    eyes() {
      const yaw = 0.35 * Math.sin((performance.now() - start) / 2000)
      const [c, s] = [Math.cos(yaw), Math.sin(yaw)]
      return [-EYE_OFFSET, EYE_OFFSET].map((offset, eye) => ({
        pose: [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, c * offset, 0, -s * offset, 1],
        projection,
        viewport,
        view: texture.createView({ dimension: '2d', baseArrayLayer: eye, arrayLayerCount: 1 })
      }))
    },
    present() {
      const encoder = device.createCommandEncoder({ label: 'vr stand-in' })
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }]
      })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.draw(3)
      pass.end()
      device.queue.submit([encoder.finish()])
    },
    end() {
      if (request !== undefined) cancelAnimationFrame(request)
      request = undefined
      texture.destroy()
      source.onEnd?.()
    }
  }
  return source
}
