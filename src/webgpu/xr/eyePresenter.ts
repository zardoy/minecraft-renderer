/**
 * Copies a drawn eye into its place in the headset's texture.
 *
 * The eye is drawn into a target of its own that has exactly the size of its viewport. Drawing into the headset's texture directly
 * needs a depth buffer of the size of the texture, not of the eye: when they differ WebGPU drops the whole eye and the headset shows
 * stripes of whatever was in the texture before (seen on a Quest 3 in another project).
 */

import type { XrEye } from './xrSource'

type Gpu = any

const SHADER = /* wgsl */ `
@group(0) @binding(0) var eye: texture_2d<f32>;
@group(0) @binding(1) var texels: sampler;
struct Out { @builtin(position) position: vec4f, @location(0) uv: vec2f }
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> Out {
  let xy = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return Out(vec4f(xy * 2.0 - 1.0, 0.0, 1.0), vec2f(xy.x, 1.0 - xy.y));
}
// our shaders write display values; an sRGB texture encodes what it is given, so it has to be given linear ones
override linearize: bool = false;
@fragment fn fragmentMain(in: Out) -> @location(0) vec4f {
  let color = textureSampleLevel(eye, texels, in.uv, 0.0).rgb;
  let linear = select(pow((color + 0.055) / 1.055, vec3f(2.4)), color / 12.92, color <= vec3f(0.04045));
  return vec4f(select(color, linear, linearize), 1.0);
}
`

export class EyePresenter {
  private readonly pipeline: Gpu
  private readonly sampler: Gpu
  private readonly groups = new WeakMap<object, Gpu>()

  constructor(
    private readonly device: Gpu,
    format: string
  ) {
    const module = device.createShaderModule({ label: 'vr eye', code: SHADER })
    this.pipeline = device.createRenderPipeline({
      label: 'vr eye',
      layout: 'auto',
      vertex: { module },
      fragment: { module, constants: { linearize: format.endsWith('-srgb') ? 1 : 0 }, targets: [{ format }] }
    })
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  }

  /** `texture`: the GPU texture the eye was drawn into. */
  present(texture: Gpu, { view, viewport }: Pick<XrEye, 'view' | 'viewport'>): void {
    let group = this.groups.get(texture)
    if (!group) {
      group = this.device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: texture.createView() },
          { binding: 1, resource: this.sampler }
        ]
      })
      this.groups.set(texture, group)
    }
    const encoder = this.device.createCommandEncoder({ label: 'vr eye' })
    // not cleared: both eyes may share one texture side by side
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'load', storeOp: 'store' }] })
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1)
    pass.setPipeline(this.pipeline)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
    this.device.queue.submit([encoder.finish()])
  }
}
