import legacyBlocks from '../lib/preflatMap.json'
import { type BlockEntity, blockEntityOf } from '../mesher-shared/blockEntityMetadata'
import { type BlockProperties, blocksOf, BlockTrait, describeBlock, isSeeThrough, traitsOf } from '../mesher-shared/blockTraits'

/** What meshing needs to know about one block state. Names and properties are those of 1.13 and later, whatever the version. */
export type BlockFacts = {
  state: number
  name: string
  properties: BlockProperties
  transparent: boolean
  /** The collision boxes are one whole block. */
  fullCube: boolean
  /** Darkens the corners next to it. */
  shadesCorners: boolean
  /** What is behind it can be seen, whatever its shape. */
  seeThrough: boolean
  /** Nothing to collide with. */
  empty: boolean
  /** Collision boxes, 0 to 1. */
  boxes: number[][]
  /** What is in it, also for waterlogged blocks. */
  liquid?: 'water' | 'lava'
  /** There is nothing but the liquid. */
  onlyLiquid: boolean
  /** Of the liquid: 0 for a source, then lower and lower to 7, from 8 on it falls. */
  level: number
  blockEntity?: BlockEntity
  /** 1.12 and older: where to look for the properties that are not part of the state. */
  completedBy?: 'sides' | 'above' | 'otherHalf'
}

const ALWAYS_IN_WATER = new Set(['seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'bubble_column'])

const calculated = legacyBlocks.clientCalculatedBlocks as Record<string, string[]>
const completedBy = (name: string): BlockFacts['completedBy'] => {
  if (calculated.directional!.includes(name)) return 'sides'
  if (calculated.block_snowy!.includes(name)) return 'above'
  if (calculated.door!.includes(name)) return 'otherHalf'
}

/** The sides of walls have heights since 1.16, before that they are only connected or not. */
const wallSide = (value: unknown) => (value === 'true' || value === true ? 'low' : value === 'false' || value === false ? 'none' : value)

const withWallHeights = ({ up, ...sides }: BlockProperties): BlockProperties => ({
  ...Object.fromEntries(Object.entries(sides).map(([key, value]) => [key, key === 'waterlogged' ? value : wallSide(value)])),
  up
})

/** The facts of the states of one version. They are looked up when a state is seen for the first time. */
export class BlockFactsTable {
  private readonly known: BlockFacts[] = []
  private readonly blocks: ReturnType<typeof blocksOf>

  constructor(version: string) {
    this.blocks = blocksOf(version)
  }

  of(state: number): BlockFacts {
    return (this.known[state] ??= this.lookUp(state))
  }

  private lookUp(state: number): BlockFacts {
    const { fromState, isLegacy } = this.blocks
    const block = fromState(state)
    const described = describeBlock(block, isLegacy)
    const { name } = described
    const isWall = name.endsWith('_wall')
    const properties = isWall ? withWallHeights({ ...described.properties(), ...(isLegacy ? { up: 'true' } : undefined) }) : described.properties()
    const has = (trait: number) => (traitsOf(block, name) & trait) !== 0
    const transparent = has(BlockTrait.transparent)
    const inWater = String(properties.waterlogged) === 'true' || ALWAYS_IN_WATER.has(name)
    const onlyLiquid = name === 'water' || name === 'lava' || name === 'bubble_column'
    return {
      state,
      name,
      properties,
      transparent,
      fullCube: has(BlockTrait.fullCube),
      shadesCorners: has(BlockTrait.shadesCorners),
      seeThrough: onlyLiquid || isSeeThrough(name, transparent),
      empty: block.boundingBox === 'empty',
      boxes: (block.shapes as number[][] | undefined) ?? [],
      liquid: name === 'lava' ? 'lava' : inWater || onlyLiquid ? 'water' : undefined,
      onlyLiquid,
      level: name === 'water' || name === 'lava' ? block.metadata : 0,
      blockEntity: blockEntityOf(name, properties),
      completedBy: isLegacy ? completedBy(name) : undefined
    }
  }
}

/**
 * In 1.12 and older the client finds out some properties by looking around. `key` names the result among all of the same state.
 *
 * @param at the facts of the blocks around it, by offset
 */
export const completeProperties = (block: BlockFacts, at: (x: number, y: number, z: number) => BlockFacts): { key: number; properties: BlockProperties } => {
  const { name, properties } = block
  switch (block.completedBy) {
    case 'sides': {
      const joinsCubes = !/redstone|tripwire/.test(name)
      const joined = Object.entries({ south: at(0, 0, 1), north: at(0, 0, -1), east: at(1, 0, 0), west: at(-1, 0, 0) }).map(
        ([side, other]) => [side, other.name === name || (joinsCubes && !other.transparent)] as const
      )
      const value = name.endsWith('_wall') ? 'low' : 'true'
      return {
        key: joined.reduce((key, [, isJoined]) => key * 2 + Number(isJoined), 0),
        properties: { ...properties, ...Object.fromEntries(joined.flatMap(([side, isJoined]) => (isJoined ? [[side, value]] : []))) }
      }
    }
    case 'above': {
      const snowy = /^snow(_block)?$/.test(at(0, 1, 0).name)
      return { key: Number(snowy), properties: snowy ? { ...properties, snowy: 'true' } : properties }
    }
    case 'otherHalf': {
      const { half } = properties
      const other = at(0, half === 'upper' ? -1 : 1, 0)
      if (other.name !== name || other.properties.half === half) return { key: 0, properties }
      const [lower, upper] = half === 'upper' ? [other, block] : [block, other]
      const { facing, open } = lower.properties
      return { key: other.state, properties: { ...upper.properties, facing, open, half } }
    }
  }
  return { key: 0, properties }
}
