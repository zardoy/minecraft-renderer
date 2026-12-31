import type * as THREE from 'three/webgpu'
import type { GpuStorageHost } from '../gpuStorage'

type FakeBuffer = { bytes: Uint8Array; destroyed: boolean }

/** A `GpuStorageHost` that keeps the bytes, so tests can check what is really in the buffers. */
export function createFakeGpu() {
  const buffers = new Map<THREE.StorageBufferAttribute, FakeBuffer>()
  const writes: Array<{ start: number; bytes: number }> = []
  const usable = (buffer: FakeBuffer): FakeBuffer => {
    if (buffer.destroyed) throw new Error('buffer used after it was destroyed')
    return buffer
  }
  const device = {
    createBuffer: ({ size }: { size: number }): FakeBuffer => ({ bytes: new Uint8Array(size), destroyed: false }),
    createCommandEncoder: () => ({
      copyBufferToBuffer: (from: FakeBuffer, fromStart: number, to: FakeBuffer, toStart: number, size: number) =>
        usable(to).bytes.set(usable(from).bytes.subarray(fromStart, fromStart + size), toStart),
      finish: () => ({})
    }),
    queue: {
      writeBuffer: (buffer: FakeBuffer, start: number, data: Uint32Array, dataStart: number, count: number) => {
        const part = data.subarray(dataStart, dataStart + count)
        if (part.length !== count) throw new Error('write past the end of the data')
        usable(buffer).bytes.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), start)
        writes.push({ start, bytes: part.byteLength })
      },
      submit() {}
    }
  }
  const host = {
    device,
    bind: (attribute: THREE.StorageBufferAttribute, buffer: FakeBuffer) => void buffers.set(attribute, buffer),
    release(attribute: THREE.StorageBufferAttribute) {
      buffers.get(attribute)!.destroyed = true
    }
  } as unknown as GpuStorageHost
  return {
    host,
    writes,
    read: (attribute: THREE.StorageBufferAttribute) => new Uint32Array(usable(buffers.get(attribute)!).bytes.slice().buffer),
    get liveBuffers() {
      return [...buffers.values()].filter(buffer => !buffer.destroyed).length
    }
  }
}
