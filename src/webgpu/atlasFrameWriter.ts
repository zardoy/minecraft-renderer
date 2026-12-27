import type * as THREE from 'three/webgpu'
import type { AtlasFrameTarget } from '../three/blockAnimations'
import type { BlockEffectsGPU } from './blockEffectsGPU'

/**
 * Lets `AnimatedBlockTextures` play its frames on WebGPU. three's `copyTextureToTexture` copies between two GPU textures there, with
 * a command buffer per copy; this writes the pixels straight from the CPU copy of the frames, like `texSubImage2D` does on WebGL.
 * The smaller versions of the texture (`AtlasMipmaps`) get the same frame.
 */
export function createAtlasFrameWriter(renderer: THREE.WebGPURenderer, effects?: Pick<BlockEffectsGPU, 'atlasTexture' | 'mipmaps'>): AtlasFrameTarget {
  return {
    copyTextureToTexture(source, atlas, region, position) {
      // uploads the atlas first if it is new: an upload after the write would bring the first frame back
      renderer.initTexture(atlas as THREE.Texture)
      const { device } = renderer.backend as any
      const texture = (renderer.backend as any).get(atlas).texture
      if (!texture) return
      const { data, width: rowWidth, height: rows } = source.image as { data: Uint8Array; width: number; height: number }
      const x = region ? region.min.x : 0
      const y = region ? region.min.y : 0
      const width = region ? region.max.x - x : rowWidth
      const height = region ? region.max.y - y : rows
      const bytesPerRow = rowWidth * 4
      device.queue.writeTexture({ texture, origin: [position.x, position.y] }, data, { offset: y * bytesPerRow + x * 4, bytesPerRow, rowsPerImage: height }, [
        width,
        height
      ])
      if (effects?.mipmaps && effects.atlasTexture === (atlas as THREE.Texture)) {
        const start = y * bytesPerRow
        effects.mipmaps.write(renderer, position.x, position.y, {
          data: data.slice(start, start + height * bytesPerRow) as Uint8Array<ArrayBuffer>,
          width,
          height
        })
      }
    }
  }
}
