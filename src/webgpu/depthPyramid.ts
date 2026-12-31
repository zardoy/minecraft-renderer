/**
 * How far away the picture is, at several sizes: what the cull pass needs to know that a section is completely behind something.
 *
 * Level 0 has one value per tile of the depth buffer: the farthest depth in it. Every further level has the farthest of 2x2 values of
 * the one before. A box is hidden when its nearest point is farther than all values its rectangle on screen touches. "Farthest" is what
 * makes that safe: one open pixel in a tile and nothing behind that tile is hidden.
 *
 * Plain WebGPU instead of a three.js compute node: this has to read the canvas' own depth texture, which three creates past its texture
 * bookkeeping (binding it to a node creates it a second time, an error).
 */

import * as THREE from 'three/webgpu'

/** Values per side of level 0 that there is room for; the tiles get larger on a screen that needs more. */
export const PYRAMID_SIZE = 512
const LEVELS = Math.log2(PYRAMID_SIZE) + 1
const MIN_TILE = 8
/** All levels, each with room for a square of `PYRAMID_SIZE >> level`. */
export const PYRAMID_LENGTH = (4 ** LEVELS - 1) / 3

/** Where a level starts in the buffer: the sum of the squares before it. The shaders have the same sum. */
export const pyramidLevelStart = (level: number): number => (4 ** LEVELS - 4 ** (LEVELS - level)) / 3

export type PyramidLayout = {
  /** Pixels per side of a level 0 tile. */
  tile: number
  /** Width and height of each level, down to 1x1. */
  levels: Array<[number, number]>
}

export function pyramidLayout(width: number, height: number): PyramidLayout {
  let tile = MIN_TILE
  while (Math.max(width, height) / tile > PYRAMID_SIZE) tile *= 2
  const levels: PyramidLayout['levels'] = [[Math.ceil(width / tile), Math.ceil(height / tile)]]
  while (Math.max(...levels.at(-1)!) > 1) {
    const [w, h] = levels.at(-1)!
    levels.push([Math.ceil(w / 2), Math.ceil(h / 2)])
  }
  return { tile, levels }
}

// depth is reversed: 0 is the sky, smaller is farther
const SHADER = /* wgsl */ `
struct Params {
  size: vec2f,    // of the depth buffer, pixels
  dims: vec2u,    // of the level being written
  below: vec2u,   // of the level it is made from
  tile: u32,
  level: u32,
}
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read_write> pyramid: array<f32>;
@group(0) @binding(2) var depthMap: texture_depth_2d;
@group(0) @binding(3) var texels: sampler;

fn place(level: u32, at: vec2u) -> u32 {
  return ((1u << ${2 * LEVELS}u) - (1u << (${2 * LEVELS}u - 2u * level))) / 3u + at.y * (${PYRAMID_SIZE}u >> level) + at.x;
}

@compute @workgroup_size(8, 8) fn fromDepth(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= p.dims)) { return; }
  let first = id.xy * p.tile;
  var farthest = 1.0;
  for (var y = 0u; y < p.tile; y += 2u) {
    for (var x = 0u; x < p.tile; x += 2u) {
      // 2x2 pixels at once, from the corner they share; past the edge it repeats the last ones
      let four = textureGather(depthMap, texels, (vec2f(first + vec2u(x, y)) + 1.0) / p.size);
      farthest = min(farthest, min(min(four.x, four.y), min(four.z, four.w)));
    }
    if (farthest <= 0.0) { break; }
  }
  pyramid[place(0u, id.xy)] = farthest;
}

@compute @workgroup_size(8, 8) fn fromBelow(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= p.dims)) { return; }
  let below = p.level - 1u;
  let a = id.xy * 2u;
  let b = min(a + 1u, p.below - 1u);
  pyramid[place(p.level, id.xy)] = min(
    min(pyramid[place(below, a)], pyramid[place(below, vec2u(b.x, a.y))]),
    min(pyramid[place(below, vec2u(a.x, b.y))], pyramid[place(below, b)])
  );
}
`

const PARAMS_STRIDE = 256
const WORKGROUP = 8

/** WebGPU objects, untyped: apps compile this file from source and may not have the WebGPU globals (`@webgpu/types`) in their TypeScript setup. */
type Gpu = any
const UNIFORM_COPY_DST = 0x40 | 0x8
const COMPUTE_STAGE = 0x4

type GpuPipelines = { fromDepth: Gpu; fromBelow: Gpu; layout: Gpu }

export class DepthPyramid {
  /** All levels, read by the cull passes. */
  readonly values = new THREE.StorageBufferAttribute(new Float32Array(PYRAMID_LENGTH), 1)
  /** Level 0 values per screen (pixels / tile, so with a fraction). */
  readonly scale = new THREE.Vector2(1, 1)
  /** Level 0 size. */
  readonly dims = new THREE.Vector2(1, 1)

  private readonly device: Gpu
  private readonly params: Gpu
  private readonly sampler: Gpu
  private pipelines: GpuPipelines | undefined
  private layout: PyramidLayout | undefined
  private boundDepth: Gpu
  private groups: Gpu[] = []

  constructor(private readonly renderer: THREE.WebGPURenderer) {
    const backend = renderer.backend as any
    this.device = backend.device
    // three creates the buffers it binds on first use, this one is written before that
    backend.createStorageAttribute(this.values)
    this.params = this.device.createBuffer({ label: 'depthPyramid params', size: PARAMS_STRIDE * LEVELS, usage: UNIFORM_COPY_DST })
    this.sampler = this.device.createSampler()
  }

  /** Fills the pyramid from what has been drawn so far into the bound render target or the canvas. */
  build(): void {
    const target = this.renderer.getRenderTarget()
    const depthTexture = target ? target.depthTexture : (this.renderer as any).getCanvasTarget().depthTexture
    const depth = (this.renderer.backend as any).get(depthTexture).texture
    if (!depth) return
    this.pipelines ??= this.createPipelines()
    if (depth !== this.boundDepth) this.bind(depth, this.pipelines.layout)

    const encoder = this.device.createCommandEncoder({ label: 'depthPyramid' })
    const pass = encoder.beginComputePass({ label: 'depthPyramid' })
    for (const [level, [width, height]] of this.layout!.levels.entries()) {
      if (level < 2) pass.setPipeline(level === 0 ? this.pipelines.fromDepth : this.pipelines.fromBelow)
      pass.setBindGroup(0, this.groups[level]!)
      pass.dispatchWorkgroups(Math.ceil(width / WORKGROUP), Math.ceil(height / WORKGROUP))
    }
    pass.end()
    this.device.queue.submit([encoder.finish()])
  }

  private createPipelines(): GpuPipelines {
    const { device } = this
    const module = device.createShaderModule({ label: 'depthPyramid', code: SHADER })
    const visibility = COMPUTE_STAGE
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility, buffer: { type: 'uniform' } },
        { binding: 1, visibility, buffer: { type: 'storage' } },
        { binding: 2, visibility, texture: { sampleType: 'depth' } },
        { binding: 3, visibility, sampler: { type: 'non-filtering' } }
      ]
    })
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
    const pipeline = (entryPoint: string) =>
      device.createComputePipeline({ label: `depthPyramid ${entryPoint}`, layout: pipelineLayout, compute: { module, entryPoint } })
    return { fromDepth: pipeline('fromDepth'), fromBelow: pipeline('fromBelow'), layout }
  }

  private bind(depth: Gpu, layout: Gpu): void {
    this.boundDepth = depth
    const { width, height } = depth
    this.layout = pyramidLayout(width, height)
    const { tile, levels } = this.layout
    this.scale.set(width / tile, height / tile)
    this.dims.set(...levels[0]!)

    const data = new ArrayBuffer(PARAMS_STRIDE * levels.length)
    for (const [level, dims] of levels.entries()) {
      const at = level * PARAMS_STRIDE
      new Float32Array(data, at, 2).set([width, height])
      new Uint32Array(data, at + 8, 6).set([...dims, ...(levels[level - 1] ?? dims), tile, level])
    }
    this.device.queue.writeBuffer(this.params, 0, data)

    const { buffer } = (this.renderer.backend as any).get(this.values)
    const view = depth.createView({ aspect: 'depth-only' })
    this.groups = levels.map((_, level) =>
      this.device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.params, offset: level * PARAMS_STRIDE, size: 32 } },
          { binding: 1, resource: { buffer } },
          { binding: 2, resource: view },
          { binding: 3, resource: this.sampler }
        ]
      })
    )
  }

  dispose(): void {
    this.params.destroy()
    this.groups = []
    this.boundDepth = undefined
    ;(this.renderer as any)._attributes?.delete(this.values)
  }
}
