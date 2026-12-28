// minecraft-data's table of 1.16.2. Newer versions ship it without defaults and constants (spruce, birch), which came out black.
import tintsJson from './blockTints.json'

export type Color = readonly [red: number, green: number, blue: number]

/** `index` is the place of the colour in `tintColors`, all the faces of shader cubes have of it. */
export type Tint = { color: Color; index: number }

/** The table the cube shaders read. The same in every thread, it is only made of the file above. */
export const tintColors: Color[] = [[1, 1, 1]]
export const NO_TINT: Tint = { color: tintColors[0]!, index: 0 }

export type TintTable = (key: string) => Tint

const makeTable = ({ data, default: other }: { data: Array<{ keys: Array<string | number>; color: number }>; default: number }): TintTable => {
  const makeTint = (rgb: number): Tint => {
    const color: Color = [((rgb >> 16) & 0xff) / 255, ((rgb >> 8) & 0xff) / 255, (rgb & 0xff) / 255]
    const known = tintColors.findIndex(entry => entry.every((value, channel) => value === color[channel]))
    return known === -1 ? { color, index: tintColors.push(color) - 1 } : { color, index: known }
  }
  const byKey = new Map<string, Tint>()
  for (const { keys, color } of data) {
    const tint = makeTint(color)
    // swamps have two, the first is the colour of most of their grass
    for (const key of keys) if (!byKey.has(String(key))) byKey.set(String(key), tint)
  }
  const fallback = makeTint(other)
  return key => byKey.get(key) ?? fallback
}

const grass = makeTable(tintsJson.grass)
const foliage = makeTable(tintsJson.foliage)
const redstone = makeTable(tintsJson.redstone)
const constant = makeTable(tintsJson.constant)

/** By biome. Water is never drawn by the cube shaders. */
export const waterTint = makeTable(tintsJson.water)

const CONSTANT_BLOCKS = new Set(['birch_leaves', 'spruce_leaves', 'lily_pad'])

/** The tint of a face with this `tintindex`, or how to get it from the name of a biome. */
export const tintOf = (tintindex: number | undefined, blockName: string, properties: Readonly<Record<string, unknown>>): Tint | TintTable => {
  if (tintindex !== 0) return NO_TINT
  if (blockName === 'redstone_wire') return redstone(String(properties.power))
  if (CONSTANT_BLOCKS.has(blockName)) return constant(blockName)
  return blockName.includes('leaves') || blockName === 'vine' ? foliage : grass
}
