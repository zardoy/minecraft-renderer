import { blockEntityBrightness, DEFAULT_LIGHTMAP_PARAMS, type BlockLightmapParams } from '../../lib/blockEntityLighting'

/** How bright the light of a block is right now: the sky light depends on the time of day. */
export class BlockEntityLights {
  /** Goes up when everything has another brightness. */
  revision = 0
  private skyLevel = 1
  private params: BlockLightmapParams = { ...DEFAULT_LIGHTMAP_PARAMS }

  /** Both 0 to 1. */
  brightnessOf(blockLight: number, skyLight: number): number {
    return blockEntityBrightness(blockLight, skyLight, this.skyLevel, this.params)
  }

  setSkyLevel(value: number): void {
    if (value === this.skyLevel) return
    this.skyLevel = value
    this.revision++
  }

  getSkyLevel(): number {
    return this.skyLevel
  }

  setLightmapParams(params: BlockLightmapParams): void {
    this.params = { ...this.params, ...params }
    this.revision++
  }

  getLightmapParams(): BlockLightmapParams {
    return { ...this.params }
  }
}
