/** Draws the slabs with WebGPU: one storage buffer of faces in fixed slots, one shared index buffer, one draw per slab. */
import { FACE_WORDS, MAX_FACES, SLAB } from './slab'

/** One slab of the tunnel on the GPU. index NaN = empty */
export type Slot = { index: number; faces: number; originX: number; originY: number }
export const emptySlots = (count: number): Slot[] => Array.from({ length: count }, () => ({ index: NaN, faces: 0, originX: 0, originY: 0 }))

const SLOT_BYTES = MAX_FACES * FACE_WORDS * 4
const SAMPLES = 4
const DEPTH = 'depth32float'
/** The multisampled picture and its depth never leave the GPU's own tile memory where the browser can say so: no memory for them. */
const TRANSIENT = (globalThis.GPUTextureUsage as { TRANSIENT_ATTACHMENT?: number } | undefined)?.TRANSIENT_ATTACHMENT ?? 0

const shader = /* wgsl */ `
struct Frame { viewProj: mat4x4f, fog: vec3f, fogFar: f32, brightness: f32, ambient: f32 }
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> faces: array<vec4u>;
@group(0) @binding(2) var<storage, read> origins: array<vec4f>; // of each slot, relative to the camera
@group(0) @binding(3) var blocks: texture_2d_array<f32>;
@group(0) @binding(4) var blockSampler: sampler;

struct Varying {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) light: vec3f,
  @location(2) relative: vec3f,
  @location(3) @interpolate(flat) tint: vec3f,
  @location(4) @interpolate(flat) texture: u32,
}

const N = array(vec3f(1,0,0), vec3f(0,0,0), vec3f(0,1,0), vec3f(0,0,0), vec3f(0,0,1), vec3f(0,0,0));
const U = array(vec3f(0,1,0), vec3f(0,0,1), vec3f(0,0,1), vec3f(1,0,0), vec3f(1,0,0), vec3f(0,1,0));
const V = array(vec3f(0,0,1), vec3f(0,1,0), vec3f(1,0,0), vec3f(0,0,1), vec3f(0,1,0), vec3f(1,0,0));
const SHADE = array(0.82, 0.82, 1.0, 0.68, 0.9, 0.9);
const FLIPPED = array(1u, 3u, 0u, 2u);

@vertex fn vertex(@builtin(vertex_index) index: u32) -> Varying {
  let face = faces[index >> 2u];
  let origin = origins[index / ${MAX_FACES * 4}u].xyz;
  var k = index & 3u;
  if ((face.y >> 30u) != 0u) { k = FLIPPED[k]; }
  let dir = (face.x >> 20u) & 7u;
  let corner = N[dir] + U[dir] * f32(k & 1u) + V[dir] * f32(k >> 1u);
  let block = vec3f(vec3u(face.x, face.x >> 8u, face.x >> 16u) & vec3u(255u, 255u, 15u));
  let packed = (select(face.z, face.w, k > 1u) >> ((k & 1u) * 16u)) & 0x7fffu;
  let level = vec3f((vec3u(packed) >> vec3u(0u, 5u, 10u)) & vec3u(31u)) / 31.0;
  let ao = f32((face.x >> (23u + k * 2u)) & 3u) / 3.0;

  var out: Varying;
  out.relative = origin + block + corner;
  out.position = frame.viewProj * vec4f(out.relative, 1.0);
  out.uv = select(select(vec2f(corner.x, 1.0 - corner.y), corner.xz, dir == 2u || dir == 3u), vec2f(corner.z, 1.0 - corner.y), dir < 2u);
  out.tint = vec3f((vec3u(face.y) >> vec3u(0u, 8u, 16u)) & vec3u(255u)) / 255.0;
  out.texture = (face.y >> 24u) & 31u;
  if (((face.y >> 29u) & 1u) != 0u) {
    out.light = vec3f(1.45);
  } else {
    let curved = level / (4.0 - 3.0 * level);
    out.light = mix(vec3f(frame.ambient), vec3f(1.0), mix(level, curved, 0.35)) * SHADE[dir] * (0.5 + 0.5 * ao);
  }
  return out;
}

@fragment fn fragment(in: Varying) -> @location(0) vec4f {
  let texel = textureSample(blocks, blockSampler, in.uv, in.texture).rgb;
  let color = texel * in.tint * in.light * 1.2;
  let far = clamp(length(in.relative) / frame.fogFar, 0.0, 1.0);
  return vec4f(mix(color, frame.fog, far * far * (2.0 - far)) * frame.brightness, 1.0);
}`

export type Camera = { x: number; y: number; z: number; yaw: number; pitch: number; roll: number; fov: number; fog: [number, number, number]; fogFar: number }

export type RendererOptions = {
  /** Where the textures are: a URL, may be a data: URL. */
  blocks: string
  slots: number
  /** 1 = normal, less darkens the picture. */
  brightness?: number
  powerPreference?: GPUPowerPreference
  onLost?(reason: string): void
}

export type DrawStats = { slabs: number; faces: number }

export class Renderer {
  readonly stats: DrawStats = { slabs: 0, faces: 0 }
  /** GPU time of the last measured frame in ms, NaN where the browser does not tell. */
  gpuMs = NaN
  private disposed = false
  private readonly device: GPUDevice
  private readonly canvas: HTMLCanvasElement | OffscreenCanvas
  private readonly context: GPUCanvasContext
  private readonly pipeline: GPURenderPipeline
  private readonly bindings: GPUBindGroup
  private readonly faces: GPUBuffer
  private readonly origins: GPUBuffer
  private readonly frame: GPUBuffer
  private readonly indices: GPUBuffer
  private readonly originData: Float32Array<ArrayBuffer>
  private readonly options: RendererOptions
  private readonly frameData = new Float32Array(24)
  private color?: GPUTexture
  private depth?: GPUTexture
  private readonly timer?: { set: GPUQuerySet; resolve: GPUBuffer; read: GPUBuffer; busy: boolean }

  private constructor(
    device: GPUDevice,
    canvas: HTMLCanvasElement | OffscreenCanvas,
    blocks: GPUTexture,
    pipeline: GPURenderPipeline,
    options: RendererOptions
  ) {
    this.device = device
    this.options = options
    this.originData = new Float32Array(options.slots * 4)
    this.canvas = canvas
    this.context = canvas.getContext('webgpu') as GPUCanvasContext
    const format = navigator.gpu.getPreferredCanvasFormat()
    this.context.configure({ device, format, alphaMode: 'opaque' })

    this.faces = device.createBuffer({ size: options.slots * SLOT_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.origins = device.createBuffer({ size: this.originData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.frame = device.createBuffer({ size: this.frameData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    this.indices = device.createBuffer({ size: MAX_FACES * 6 * 2, usage: GPUBufferUsage.INDEX, mappedAtCreation: true })
    const indices = new Uint16Array(this.indices.getMappedRange())
    for (let f = 0; f < MAX_FACES; f++)
      indices.set(
        [0, 1, 2, 2, 1, 3].map(i => f * 4 + i),
        f * 6
      )
    this.indices.unmap()

    this.pipeline = pipeline
    const sampler = device.createSampler({ magFilter: 'nearest', minFilter: 'linear', mipmapFilter: 'linear' })
    this.bindings = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.frame } },
        { binding: 1, resource: { buffer: this.faces } },
        { binding: 2, resource: { buffer: this.origins } },
        { binding: 3, resource: blocks.createView({ dimension: '2d-array' }) },
        { binding: 4, resource: sampler }
      ]
    })
    if (device.features.has('timestamp-query')) {
      this.timer = {
        set: device.createQuerySet({ type: 'timestamp', count: 2 }),
        resolve: device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
        read: device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
        busy: false
      }
    }
  }

  static async create(canvas: HTMLCanvasElement | OffscreenCanvas, options: RendererOptions): Promise<Renderer> {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: options.powerPreference ?? 'high-performance' })
    if (!adapter) throw new Error('This browser has no WebGPU')
    const device = await adapter.requestDevice({ requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [] })
    let renderer: Renderer | undefined
    let failed = false
    // not by the reason: Safari says "destroyed" after a crash of its graphics process too
    void device.lost.then(info => !failed && !renderer?.disposed && options.onLost?.(info.message || info.reason))
    device.onuncapturederror = e => console.error(e.error.message)
    try {
      const [blocks, pipeline] = await Promise.all([loadBlocks(device, options.blocks), createPipeline(device)])
      renderer = new Renderer(device, canvas, blocks, pipeline, options)
      return renderer
    } catch (error) {
      failed = true
      device.destroy()
      throw error
    }
  }

  /** Frees everything on the GPU. */
  dispose(): void {
    this.disposed = true
    this.context.unconfigure()
    this.device.destroy()
  }

  upload(slot: number, data: ArrayBuffer, bytes: number): void {
    if (bytes) this.device.queue.writeBuffer(this.faces, slot * SLOT_BYTES, data, 0, bytes)
  }

  /** In CSS pixels. Cheap when nothing changed. */
  setSize(cssWidth: number, cssHeight: number, pixelRatio: number): void {
    const { canvas, device } = this,
      limit = device.limits.maxTextureDimension2D
    const pixels = (css: number) => Math.min(limit, Math.max(1, Math.round(css * pixelRatio)))
    const width = pixels(cssWidth),
      height = pixels(cssHeight)
    if (this.color && canvas.width === width && canvas.height === height) return
    canvas.width = width
    canvas.height = height
    this.color?.destroy()
    this.depth?.destroy()
    const target = (format: GPUTextureFormat) =>
      device.createTexture({ size: [width, height], format, sampleCount: SAMPLES, usage: GPUTextureUsage.RENDER_ATTACHMENT | TRANSIENT })
    this.color = target(navigator.gpu.getPreferredCanvasFormat())
    this.depth = target(DEPTH)
  }

  draw(slots: Slot[], camera: Camera): void {
    if (!this.color) this.setSize(this.canvas.width, this.canvas.height, 1)
    const { device, originData, frameData, stats, timer } = this
    const forward = writeViewProjection(frameData, camera, this.canvas.width / this.canvas.height)
    frameData.set([...camera.fog, camera.fogFar, this.options.brightness ?? 1, 0.11], 16)
    device.queue.writeBuffer(this.frame, 0, frameData)
    // world coordinates only meet here, in doubles: the GPU sees small numbers however far the player got
    slots.forEach((s, i) => originData.set([s.originX - camera.x, s.originY - camera.y, s.index * SLAB - camera.z], i * 4))
    device.queue.writeBuffer(this.origins, 0, originData)

    const visible = slots
      .map((s, i) => ({ faces: s.faces, slot: i, z: originData[i * 4 + 2]! + SLAB / 2, x: originData[i * 4]! + 128, y: originData[i * 4 + 1]! + 128 }))
      // NaN for an empty slot: not visible. 40 = radius of the sphere around a slab
      .filter(s => s.faces > 0 && s.x * forward[0] + s.y * forward[1] + s.z * forward[2] > -40 && Math.abs(s.z) < camera.fogFar + SLAB)
      .sort((a, b) => Math.abs(a.z) - Math.abs(b.z))

    const encoder = device.createCommandEncoder()
    const measure = timer && !timer.busy
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.color!.createView(),
          resolveTarget: this.context.getCurrentTexture().createView(),
          clearValue: [...(camera.fog.map(v => v * (this.options.brightness ?? 1)) as Camera['fog']), 1],
          loadOp: 'clear',
          storeOp: 'discard'
        }
      ],
      depthStencilAttachment: { view: this.depth!.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'discard' },
      timestampWrites: measure ? { querySet: timer.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined
    })
    pass.setPipeline(this.pipeline)
    pass.setBindGroup(0, this.bindings)
    pass.setIndexBuffer(this.indices, 'uint16')
    stats.slabs = visible.length
    stats.faces = 0
    for (const s of visible) {
      pass.drawIndexed(s.faces * 6, 1, 0, s.slot * MAX_FACES * 4)
      stats.faces += s.faces
    }
    pass.end()
    if (measure) {
      encoder.resolveQuerySet(timer.set, 0, 2, timer.resolve, 0)
      encoder.copyBufferToBuffer(timer.resolve, 0, timer.read, 0, 16)
    }
    device.queue.submit([encoder.finish()])
    if (measure) {
      timer.busy = true
      const done = () => {
        const [a, b] = new BigUint64Array(timer.read.getMappedRange()) as unknown as [bigint, bigint]
        this.gpuMs = Number(b - a) / 1e6
        timer.read.unmap()
        timer.busy = false
      }
      // rejects when the device goes away meanwhile
      timer.read.mapAsync(GPUMapMode.READ).then(done, () => {})
    }
  }
}

function createPipeline(device: GPUDevice): Promise<GPURenderPipeline> {
  const module = device.createShaderModule({ code: shader })
  return device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'fragment', targets: [{ format: navigator.gpu.getPreferredCanvasFormat() }] },
    primitive: { topology: 'triangle-list', cullMode: 'back' },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    multisample: { count: SAMPLES }
  })
}

/** Camera at the origin, looking along yaw and pitch; depth goes from 1 (near) to 0 (infinitely far). Returns the look direction. */
function writeViewProjection(out: Float32Array, { yaw, pitch, roll, fov }: Camera, aspect: number): [number, number, number] {
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw),
    cp = Math.cos(pitch),
    sp = Math.sin(pitch),
    cr = Math.cos(roll),
    sr = Math.sin(roll)
  const f: [number, number, number] = [sy * cp, sp, cy * cp]
  const r0 = [-cy, 0, sy],
    u0 = [-sy * sp, cp, -cy * sp]
  const r = r0.map((v, i) => v * cr + u0[i]! * sr),
    u = u0.map((v, i) => v * cr - r0[i]! * sr)
  const h = 1 / Math.tan(fov / 2),
    near = 0.05
  for (let i = 0; i < 3; i++) out.set([(r[i]! * h) / aspect, u[i]! * h, 0, f[i]!], i * 4)
  out.set([0, 0, near, 0], 12)
  return f
}

/** The strip of 16x16 tiles as an array texture with mipmaps: without them the walls would flicker at speed. */
async function loadBlocks(device: GPUDevice, url: string): Promise<GPUTexture> {
  const image = await createImageBitmap(await (await fetch(url)).blob(), { colorSpaceConversion: 'none' })
  const context = new OffscreenCanvas(16, image.height).getContext('2d')!
  context.drawImage(image, 0, 0)
  const layers = image.height / 16
  const texture = device.createTexture({
    size: [16, 16, layers],
    mipLevelCount: 5,
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  })
  let data = new Uint8Array(context.getImageData(0, 0, 16, image.height).data)
  for (let level = 0, size = 16; size >= 1; level++, size >>= 1) {
    device.queue.writeTexture({ texture, mipLevel: level }, data, { bytesPerRow: size * 4, rowsPerImage: size }, [size, size, layers])
    const half = size >> 1,
      next = new Uint8Array(half * half * layers * 4)
    for (let y = 0; y < half * layers; y++)
      for (let x = 0; x < half; x++)
        for (let c = 0; c < 4; c++) {
          const at = (px: number, py: number) => data[((y * 2 + py) * size + x * 2 + px) * 4 + c]!
          next[(y * half + x) * 4 + c] = (at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4
        }
    data = next
  }
  return texture
}
