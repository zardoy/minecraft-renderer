import HoldingBlock from './holdingBlock'
import HoldingBlockLegacy from './holdingBlockLegacy'
import type { HoldingBlockHost, IHoldingBlock } from './holdingBlockTypes'

export function createHoldingBlock(worldRenderer: HoldingBlockHost, offHand: boolean = false): IHoldingBlock {
  const config = worldRenderer.displayOptions.inWorldRenderingConfig
  if (config.handRenderer === 'legacy') {
    return new HoldingBlockLegacy(worldRenderer, offHand)
  }
  return new HoldingBlock(worldRenderer, offHand)
}
