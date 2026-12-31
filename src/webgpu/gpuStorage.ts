/**
 * Storage buffers that only exist on the GPU.
 *
 * three.js creates the buffer of a `StorageBufferAttribute` from the attribute's array and keeps that array, so all world geometry was in
 * memory twice. Here the buffer is created first and handed to three, which then uses it as it is; the array is empty.
 */

import * as THREE from 'three/webgpu'

/** The parts of the renderer this needs. Tests have a stand-in, see `tests/fakeGpu.ts`. */
export type GpuStorageHost = {
  device: Pick<GPUDevice, 'createBuffer' | 'createCommandEncoder' | 'queue'>
  /** Makes three use this buffer for the attribute. */
  bind: (attribute: THREE.StorageBufferAttribute, buffer: GPUBuffer) => void
  /** Frees the attribute's buffer. */
  release: (attribute: THREE.StorageBufferAttribute) => void
}

export function gpuStorageHost(renderer: THREE.WebGPURenderer): GpuStorageHost {
  const { backend } = renderer as any
  return {
    device: backend.device,
    bind: (attribute, buffer) => {
      backend.get(attribute).buffer = buffer
    },
    release: attribute => {
      const { buffer } = backend.get(attribute) as { buffer?: GPUBuffer }
      // three only knows attributes that were drawn or computed with
      if ((renderer as any)._attributes?.delete(attribute) === null) backend.delete(attribute)
      buffer?.destroy()
    }
  }
}

// GPUBufferUsage.STORAGE | COPY_SRC | COPY_DST; the global does not exist where the unit tests run
const USAGE = 0x80 | 0x04 | 0x08

/** An attribute of `count` items without a CPU side. The GPU starts it with zeros. */
export function createGpuAttribute(host: GpuStorageHost, count: number, wordsPerItem: number): { attribute: THREE.StorageBufferAttribute; buffer: GPUBuffer } {
  const attribute = new THREE.StorageBufferAttribute(new Uint32Array(0), wordsPerItem)
  ;(attribute as { count: number }).count = count
  const buffer = host.device.createBuffer({ size: count * wordsPerItem * 4, usage: USAGE })
  host.bind(attribute, buffer)
  return { attribute, buffer }
}

/** A growing GPU-only array of items with a fixed number of 32-bit words. */
export class GpuStorage {
  attribute!: THREE.StorageBufferAttribute
  private buffer!: GPUBuffer
  private replaced: THREE.StorageBufferAttribute[] = []

  /** `itemSize`: words per element of the attribute, which is what the shaders index (an item can have several). */
  constructor(
    private readonly host: GpuStorageHost,
    private items: number,
    private readonly wordsPerItem: number,
    private readonly itemSize: number
  ) {
    this.allocate(items)
  }

  private allocate(items: number): void {
    const { attribute, buffer } = createGpuAttribute(this.host, (items * this.wordsPerItem) / this.itemSize, this.itemSize)
    this.attribute = attribute
    this.buffer = buffer
    this.items = items
  }

  get byteLength(): number {
    return this.items * this.wordsPerItem * 4
  }

  /** Writes items at once, in order with everything else that is submitted: frames that are already submitted do not see it. */
  write(start: number, words: Uint32Array, count: number): void {
    this.host.device.queue.writeBuffer(this.buffer, start * this.wordsPerItem * 4, words as Uint32Array<ArrayBuffer>, 0, count * this.wordsPerItem)
  }

  /** Replaces `attribute` by a larger one with the same first `used` items. The old one stays until `releaseReplaced`. */
  grow(items: number, used: number): void {
    const { attribute, buffer } = this
    this.allocate(items)
    this.replaced.push(attribute)
    if (used === 0) return
    const { device } = this.host
    const encoder = device.createCommandEncoder()
    encoder.copyBufferToBuffer(buffer, 0, this.buffer, 0, used * this.wordsPerItem * 4)
    device.queue.submit([encoder.finish()])
  }

  /** To be called once nothing is drawn with the replaced attributes any more. */
  releaseReplaced(): void {
    for (const attribute of this.replaced) this.host.release(attribute)
    this.replaced = []
  }

  dispose(): void {
    this.releaseReplaced()
    this.host.release(this.attribute)
  }
}
