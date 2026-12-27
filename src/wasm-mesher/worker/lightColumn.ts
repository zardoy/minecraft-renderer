import { PACKED_LIGHT_SECTION_BYTES } from '../../mesher-shared/lightNibblePack'

/** 16³ light values per section. */
export const LIGHT_BLOCKS_PER_SECTION = 4096
const WORDS_PER_SECTION = LIGHT_BLOCKS_PER_SECTION / 8

/**
 * Light of one 16³ section, 4 bits per block: block `x + z * 16 + y * 256` is nibble `index % 8` of word `index >> 3`, lowest first.
 * That is also the layout of prismarine-chunk light sections (`BitArray.data`) and of the packed 2048-byte sections of the light owner.
 *
 * Never written after it was created. That is what lets the server light, the displayed light and the prismarine column hold the same array,
 * and all sections with one value everywhere (most of them: open sky, solid ground) share 16 arrays.
 */
export type LightSection = Uint32Array

const uniformSections: Array<LightSection | undefined> = []

/** The shared section with `value` (0..15) in every block. */
export function uniformLightSection(value: number): LightSection {
  return (uniformSections[value] ??= new Uint32Array(WORDS_PER_SECTION).fill(value * 0x11_11_11_11))
}

/** Packs 4096 one-byte values (0..15) of `src`, starting at `start`. */
export function packLightSection(src: Uint8Array, start: number): LightSection {
  const first = src[start]!
  const end = start + LIGHT_BLOCKS_PER_SECTION
  let i = start + 1
  while (i < end && src[i] === first) i++
  if (i === end) return uniformLightSection(first)

  const section = new Uint32Array(WORDS_PER_SECTION)
  for (let word = 0, o = start; word < WORDS_PER_SECTION; word++, o += 8) {
    section[word] =
      src[o]! |
      (src[o + 1]! << 4) |
      (src[o + 2]! << 8) |
      (src[o + 3]! << 12) |
      (src[o + 4]! << 16) |
      (src[o + 5]! << 20) |
      (src[o + 6]! << 24) |
      (src[o + 7]! << 28)
  }
  return section
}

/** From a packed 2048-byte section (light owner format). Copies, so the message it came with is not kept alive. */
export function lightSectionFromPacked(packed: Uint8Array): LightSection {
  const section = new Uint32Array(WORDS_PER_SECTION)
  new Uint8Array(section.buffer).set(packed.length > PACKED_LIGHT_SECTION_BYTES ? packed.subarray(0, PACKED_LIGHT_SECTION_BYTES) : packed)
  const first = section[0]!
  const uniform = uniformLightSection(first & 15)
  return first === uniform[0] && section.every(word => word === first) ? uniform : section
}

function sameLight(a: LightSection, b: LightSection): boolean {
  if (a === b) return true
  for (let i = 0; i < WORDS_PER_SECTION; i++) if (a[i] !== b[i]) return false
  return true
}

/** One light channel (sky or block) of a column. */
export class LightColumn {
  private constructor(private readonly sections: LightSection[]) {}

  static empty(numSections: number): LightColumn {
    return new LightColumn(new Array<LightSection>(numSections).fill(uniformLightSection(0)))
  }

  /** Changes to the copy do not show in the original; costs one pointer per section. */
  clone(): LightColumn {
    return new LightColumn([...this.sections])
  }

  getSection(sectionIndex: number): LightSection {
    return this.sections[sectionIndex]!
  }

  /** Keeps the array it has when the light is the same, so that it stays shared. */
  setSection(sectionIndex: number, light: LightSection): void {
    if (!sameLight(this.sections[sectionIndex]!, light)) this.sections[sectionIndex] = light
  }

  /** Value of the block with column index `x + z * 16 + y * 256`. */
  get(blockIndex: number): number {
    const word = this.sections[Math.floor(blockIndex / LIGHT_BLOCKS_PER_SECTION)]![(blockIndex % LIGHT_BLOCKS_PER_SECTION) >> 3]!
    return (word >>> ((blockIndex & 7) * 4)) & 15
  }
}

/** Writes one byte per block for a section. `out` is the column buffer as 32-bit words. */
export function unpackLightSection(section: LightSection, out: Uint32Array, sectionIndex: number): void {
  let o = sectionIndex * (LIGHT_BLOCKS_PER_SECTION / 4)
  const value = section[0]! & 15
  if (section === uniformSections[value]) {
    out.fill(value * 0x01_01_01_01, o, o + LIGHT_BLOCKS_PER_SECTION / 4)
    return
  }
  for (let i = 0; i < WORDS_PER_SECTION; i++) {
    const word = section[i]!
    let low = word & 0xff_ff
    low = (low | (low << 8)) & 0x00_ff_00_ff
    out[o++] = (low | (low << 4)) & 0x0f_0f_0f_0f
    let high = word >>> 16
    high = (high | (high << 8)) & 0x00_ff_00_ff
    out[o++] = (high | (high << 4)) & 0x0f_0f_0f_0f
  }
}

type PrismarineLightSection = { data: Uint32Array; bitsPerValue: number; set: (index: number, value: number) => void }

/** The section now holds a shared array: give it its own copy before anything writes to it. */
function copyBeforeFirstWrite(this: PrismarineLightSection, index: number, value: number): void {
  this.data = this.data.slice()
  this.set = Object.getPrototypeOf(this).set
  this.set(index, value)
}

/**
 * Makes a light section of a prismarine column read from `light`, without copying the values.
 * Returns false when this column stores light in another way (1.13 and older).
 */
export function shareLightWithPrismarineSection(section: unknown, light: LightSection): boolean {
  const target = section as Partial<PrismarineLightSection> | null | undefined
  if (target?.bitsPerValue !== 4 || !(target.data instanceof Uint32Array) || target.data.length !== WORDS_PER_SECTION) return false
  target.data = light
  target.set = copyBeforeFirstWrite
  return true
}
