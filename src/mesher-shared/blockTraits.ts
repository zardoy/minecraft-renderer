import MinecraftData from 'minecraft-data'
import PrismarineBlockLoader from 'prismarine-block'
import moreBlockData from '../lib/moreBlockDataGenerated.json'
import legacyBlocks from '../lib/preflatMap.json'

/** Bits, the same as in `block_traits.rs`. */
export const BlockTrait = {
  /** Never drawn, like air. */
  invisible: 1,
  transparent: 2,
  /** Darkens the corners next to it. */
  shadesCorners: 4,
  /** Two of the same kind hide the faces between them, like glass. */
  joinsItsLike: 8,
  /** An opaque full cube, nothing behind it can be seen. */
  occluding: 16,
  /** Water, and everything that is in it. */
  water: 32,
  /** From far above only what is below it counts: air, plants, torches. */
  lookThrough: 64,
  /** From far above it gives the block below another colour, but no height: a layer of snow, a carpet. */
  cover: 128,
  /** The collision boxes are one whole block. Not a part of the table: only the TypeScript side reads it. */
  fullCube: 256,
  /** Both bits: leaves and the caps of huge mushrooms. From far away they are drawn above the ground, not down to it. */
  crown: 64 | 128
} as const

type Block = import('prismarine-block').Block
type VersionBlocks = { fromState: (state: number) => Block; isLegacy: boolean; lastState: number }

const { invisibleBlocks, noOcclusions } = moreBlockData as Record<'invisibleBlocks' | 'noOcclusions', object>
const legacyNames = legacyBlocks.blocks as Record<string, string>

/** The block of 1.13+ for a number of 1.12 and older, "oak_log[axis=y]". */
const legacyBlockText = (type: number, metadata: number): string | undefined => legacyNames[`${type}:${metadata}`] ?? firstOfType[type]

const firstOfType: Record<number, string> = {}
for (const [key, text] of Object.entries(legacyNames)) firstOfType[Number(key.split(':')[0])] ??= text

export const blocksOf = (version: string): VersionBlocks => {
  const { blocksArray, supportFeature } = MinecraftData(version) as unknown as {
    blocksArray: Array<{ maxStateId: number }>
    supportFeature: (name: string) => boolean
  }
  const BlockClass = PrismarineBlockLoader(version)
  return {
    fromState: state => BlockClass.fromStateId(state, 0),
    isLegacy: !supportFeature('blockStateId'),
    lastState: Math.max(...blocksArray.map(block => block.maxStateId))
  }
}

export type BlockProperties = Readonly<Record<string, unknown>>

/** Of any version, the way 1.13 and later say it. */
export const describeBlock = (block: Block, isLegacy: boolean): { name: string; properties: () => BlockProperties } => {
  if (!isLegacy) return { name: block.name, properties: () => block.getProperties() }
  const text = legacyBlockText(block.type, block.metadata)
  if (!text) return { name: block.name, properties: () => ({}) }
  const [name, list] = text.replace(']', '').split('[') as [string, string?]
  return { name, properties: () => Object.fromEntries((list?.split(',') ?? []).map(entry => entry.split('='))) }
}

/** What is behind it can be seen although it may fill the whole block. The list is of 1.20, the names after it are newer. */
export const isSeeThrough = (name: string, transparent: boolean): boolean =>
  name in noOcclusions || (transparent && /glass|ice|leaves|copper_grate|spawner|^vault$/.test(name))

/** They have no property that says so. */
const ALWAYS_IN_WATER = new Set(['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'bubble_column'])

/** Without collision boxes, but not to be looked through from above. */
const SEEN_FROM_ABOVE = new Set(['water', 'lava', 'powder_snow', 'nether_portal', 'end_portal', 'end_gateway'])

/** `block` can be of 1.12 and older, then it has no properties and water is a block of its own. */
export const isInWater = (block: Block, name: string): boolean =>
  name === 'water' || ALWAYS_IN_WATER.has(name) || String(block.getProperties().waterlogged) === 'true'

const isLookedThrough = (block: Block, name: string): boolean => {
  if (name in invisibleBlocks) return true
  return block.boundingBox === 'empty' && !SEEN_FROM_ABOVE.has(name) && !isInWater(block, name)
}

const fromAbove = (block: Block, name: string): number => {
  if (/_leaves$|mushroom_block$|wart_block$|^shroomlight$/.test(name)) return BlockTrait.crown
  if (/^snow$|carpet$|^lily_pad$/.test(name)) return BlockTrait.cover
  return isLookedThrough(block, name) ? BlockTrait.lookThrough : 0
}

export const traitsOf = (block: Block, name: string): number => {
  const [box, more] = (block.shapes as number[][] | undefined) ?? []
  const fullCube = box !== undefined && more === undefined && box.every((value, index) => value === (index < 3 ? 0 : 1))
  // minecraft-data says it for the ore of 1.12 and older
  const transparent = block.transparent && name !== 'redstone_ore'
  const isWall = fullCube && block.boundingBox === 'block' && !isSeeThrough(name, transparent)
  return (
    (name in invisibleBlocks ? BlockTrait.invisible : 0) |
    (transparent ? BlockTrait.transparent : 0) |
    (isWall ? BlockTrait.shadesCorners : 0) |
    (/glass|ice/.test(name) ? BlockTrait.joinsItsLike : 0) |
    (isWall && !transparent ? BlockTrait.occluding : 0) |
    (fullCube ? BlockTrait.fullCube : 0) |
    (isInWater(block, name) ? BlockTrait.water : 0) |
    fromAbove(block, name)
  )
}

const tables = new Map<string, Uint8Array>()

/** What the Rust side has to know about blocks: the traits of every state. */
export const getBlockTraits = (version: string): Uint8Array => {
  let table = tables.get(version)
  if (!table) {
    const { fromState, isLegacy, lastState } = blocksOf(version)
    table = new Uint8Array(1 << 16)
    for (let state = 0; state <= lastState; state++) {
      const block = fromState(state)
      table[state] = traitsOf(block, describeBlock(block, isLegacy).name)
    }
    table[0]! |= BlockTrait.invisible | BlockTrait.lookThrough
    tables.set(version, table)
  }
  return table
}
