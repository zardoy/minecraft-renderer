/** The HUD and menu panel of a VR session (`three/world/vrUi.ts`) on WebGPU: how the page's UI gets into its texture. */

import * as THREE from 'three/webgpu'
import type { VrUiHost, VrUiSurface } from '../../three/world/vrUi'

/** WebGPU objects, untyped, see `depthPyramid.ts`. */
type Gpu = any
const TEXTURE_BINDING = 0x4
const COPY_DST = 0x2
const RENDER_ATTACHMENT = 0x10

class VrUiSurfaceGPU implements VrUiSurface {
  readonly texture: THREE.ExternalTexture
  private readonly gpuTexture: Gpu

  constructor(
    private readonly device: Gpu,
    size: { width: number; height: number }
  ) {
    this.gpuTexture = device.createTexture({
      label: 'vr ui',
      size: [size.width, size.height],
      format: 'rgba8unorm',
      usage: TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT
    })
    this.texture = new THREE.ExternalTexture(this.gpuTexture)
    this.texture.minFilter = THREE.LinearFilter
    this.texture.generateMipmaps = false
  }

  upload(element: HTMLElement, width: number, height: number): void {
    this.device.queue.drawElementImageToTexture({ source: element }, { texture: this.gpuTexture, size: { width, height }, premultipliedAlpha: false })
  }

  dispose(): void {
    this.texture.dispose()
    this.gpuTexture.destroy()
  }
}

export function createWebGPUVrUiHost(renderer: THREE.WebGPURenderer, head: THREE.Object3D, rays: THREE.Object3D[]): VrUiHost {
  const { device } = renderer.backend as any
  return {
    supported: typeof device.queue.drawElementImageToTexture === 'function',
    canvas: renderer.domElement,
    createSurface: size => new VrUiSurfaceGPU(device, size),
    getController: index => rays[index]!,
    getHead: () => head
  }
}
