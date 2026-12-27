/**
 * Copies a prismarine-chunk column of any version into one `Uint32Array` for the world worker (format: wasm-mesher/src/column_dump.rs).
 *
 * prismarine-chunk keeps everything in packed arrays already, so this only puts those behind each other: no JSON, no block by block
 * reading. The renderer gets its chunks only this way, whatever the version and wherever they come from.
 */

/** `BitArray` and `BitArrayNoSpan` of prismarine-chunk. Only the latter keeps values inside of a 64-bit word and has `valuesPerLong`. */
type BitArray = { data: Uint32Array; bitsPerValue: number; valuesPerLong?: number }
/** Section of 1.9 - 1.17, and the palette containers of 1.18+ (there without a palette: `Direct`, with `value`: `Single`). */
type Container = { data?: BitArray; palette?: number[] | null; value?: number }
type Part = ArrayLike<number>

export type PrismarineColumn = {
  sections: any[]
  minY?: number
  /** 1.18+: containers per section. 1.15 - 1.17: 64 per section in one list. 1.9 - 1.14: 256, one per block column. */
  biomes?: any[]
  /** 1.8 */
  biome?: Uint8Array
  skyLightSent?: boolean
  /** 1.14+: one more section below and one above the world. */
  blockLightSections?: Array<BitArray | null>
  skyLightSections?: Array<BitArray | null>
}

const BLOCKS = 4096
const LIGHT_WORDS = BLOCKS / 8
const SPANS = 1 << 8
const PACKED = 1 << 8
const UNKNOWN = 0xff_ff_ff_ff
const DEFAULT_BIOME = 1

/** A copy in whole words: a Buffer can start anywhere, and its own `slice` does not copy. */
const wordsOf = (bytes: Uint8Array, start: number, length: number) => new Uint32Array(Uint8Array.prototype.slice.call(bytes, start, start + length).buffer)

const pushSingle = (parts: Part[], value: number) => parts.push([0, value])

const pushContainer = (parts: Part[], container: Container) => {
  const { data, palette, value } = container
  if (!data) {
    pushSingle(parts, value ?? 0)
    return
  }
  const spans = data.valuesPerLong === undefined ? SPANS : 0
  parts.push([(data.bitsPerValue | spans | ((palette?.length ?? 0) << 16)) >>> 0, data.data.length], palette ?? [], data.data)
}

const pushLight = (parts: Part[], words: Uint32Array | undefined) => {
  if (!words || words.length !== LIGHT_WORDS) {
    parts.push([UNKNOWN])
    return
  }
  const value = words[0]! & 15
  if (words[0] === Math.imul(value, 0x11_11_11_11) >>> 0 && words.every(word => word === words[0])) parts.push([value])
  else parts.push([PACKED], words)
}

const pushBlocks = (parts: Part[], section: any) => {
  if (!section) {
    pushSingle(parts, 0)
  } else if (section.data instanceof Uint8Array) {
    // 1.8: 16 bits per block
    const words = wordsOf(section.data, 0, BLOCKS * 2)
    if (words.every(word => word === words[0]) && words[0]! >>> 16 === (words[0]! & 0xff_ff)) pushSingle(parts, words[0]! & 0xff_ff)
    else parts.push([16, words.length], words)
  } else {
    // up to 1.17 the section is the container itself, after that it has one
    pushContainer(parts, section.data.data instanceof Uint32Array ? section : section.data)
  }
}

const pushBiomes = (parts: Part[], column: PrismarineColumn, sectionIndexes: number[]) => {
  const biomes = column.biome ?? column.biomes ?? []
  if (biomes.length === 256) {
    parts.push([1], biomes as Part)
    return
  }
  parts.push([0])
  if (typeof biomes[0] === 'number') {
    for (const index of sectionIndexes) {
      const cells = (biomes as number[]).slice(index * 64, (index + 1) * 64)
      if (index < 0 || cells.length < 64 || cells.every(cell => cell === cells[0])) {
        pushSingle(parts, index < 0 ? DEFAULT_BIOME : (cells[0] ?? DEFAULT_BIOME))
        continue
      }
      // a palette and 8 bits, simply packed: 64 cells have at most 64 different biomes
      const palette = [...new Set(cells)]
      const packed = new Uint8Array(64)
      for (const [cell, biome] of cells.entries()) packed[cell] = palette.indexOf(biome)
      parts.push([8 | (palette.length << 16), 16], palette, new Uint32Array(packed.buffer))
    }
    return
  }
  for (const index of sectionIndexes) {
    const container = (biomes as any[])[index]?.data as Container | undefined
    if (container) pushContainer(parts, container)
    else pushSingle(parts, DEFAULT_BIOME)
  }
}

const pushAllLight = (parts: Part[], column: PrismarineColumn, sectionIndexes: number[]) => {
  const { blockLightSections, skyLightSections, sections } = column
  if (blockLightSections && skyLightSections) {
    for (const light of [blockLightSections, skyLightSections]) for (const index of sectionIndexes) pushLight(parts, light[index + 1]?.data)
    pushLight(parts, skyLightSections[sectionIndexes.at(-1)! + 2]?.data)
    return
  }
  // before 1.14 the light belongs to the section
  for (const channel of ['blockLight', 'skyLight'] as const) {
    for (const index of sectionIndexes) {
      const section = sections[index]
      if (section?.data instanceof Uint8Array) {
        const bytes: Uint8Array = section.data
        const start = channel === 'blockLight' ? BLOCKS * 2 : (BLOCKS * 5) / 2
        const isThere = bytes.length >= start + BLOCKS / 2 && (channel === 'blockLight' || column.skyLightSent !== false)
        pushLight(parts, isThere ? wordsOf(bytes, start, BLOCKS / 2) : undefined)
      } else {
        pushLight(parts, section?.[channel]?.data)
      }
    }
  }
  pushLight(parts, undefined)
}

export const packColumn = (column: PrismarineColumn, worldMinY: number, worldHeight: number): Uint32Array<ArrayBuffer> => {
  const first = (worldMinY - (column.minY ?? 0)) >> 4
  const sectionIndexes = Array.from({ length: worldHeight >> 4 }, (_, index) => first + index)
  const parts: Part[] = []
  for (const index of sectionIndexes) pushBlocks(parts, column.sections[index])
  pushBiomes(parts, column, sectionIndexes)
  pushAllLight(parts, column, sectionIndexes)

  const packed = new Uint32Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    packed.set(part, offset)
    offset += part.length
  }
  return packed
}
