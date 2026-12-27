import Chunks from 'prismarine-chunk'
import { Vec3 } from 'vec3'
import { describe, expect, it } from 'vitest'
import { packUnpackedLightSection } from '../../mesher-shared/lightNibblePack'
import {
  LIGHT_BLOCKS_PER_SECTION,
  LightColumn,
  lightSectionFromPacked,
  packLightSection,
  shareLightWithPrismarineSection,
  uniformLightSection,
  unpackLightSection
} from './lightColumn'

/** every value 0..15, no two neighbours alike */
const varied = Uint8Array.from({ length: LIGHT_BLOCKS_PER_SECTION }, (_, i) => (i * 7 + (i >> 4) * 3 + (i >> 8)) & 15)

function unpack(section: Uint32Array): Uint8Array {
  const out = new Uint8Array(LIGHT_BLOCKS_PER_SECTION)
  unpackLightSection(section, new Uint32Array(out.buffer), 0)
  return out
}

describe('light sections', () => {
  it('packs and unpacks every value', () => {
    expect(unpack(packLightSection(varied, 0))).toEqual(varied)
    for (let value = 0; value < 16; value++) expect(unpack(uniformLightSection(value)).every(v => v === value)).toBe(true)
  })

  it('reads the section at the given place of a column', () => {
    const column = new Uint8Array(3 * LIGHT_BLOCKS_PER_SECTION).fill(5)
    column.set(varied, LIGHT_BLOCKS_PER_SECTION)
    expect(unpack(packLightSection(column, LIGHT_BLOCKS_PER_SECTION))).toEqual(varied)
    expect(packLightSection(column, 0)).toBe(uniformLightSection(5))
  })

  it('has the same layout as the light owner format, and does not keep the message it came with', () => {
    const message = new Uint8Array(3 * 2048)
    message.set(packUnpackedLightSection(varied), 2048)
    const section = lightSectionFromPacked(message.subarray(2048, 4096))
    expect(section).toEqual(packLightSection(varied, 0))
    expect(section.buffer.byteLength).toBe(2048)
  })

  it('shares sections with one value everywhere, whatever they came from', () => {
    expect(packLightSection(new Uint8Array(LIGHT_BLOCKS_PER_SECTION).fill(15), 0)).toBe(uniformLightSection(15))
    expect(lightSectionFromPacked(new Uint8Array(2048).fill(0xff))).toBe(uniformLightSection(15))
    expect(lightSectionFromPacked(new Uint8Array(2048).fill(0x5f))).not.toBe(uniformLightSection(15))
  })
})

describe('LightColumn', () => {
  it('a copy shares the sections and can change without the original', () => {
    const column = LightColumn.empty(4)
    column.setSection(1, packLightSection(varied, 0))
    const copy = column.clone()
    expect(copy.getSection(1)).toBe(column.getSection(1))
    copy.setSection(1, uniformLightSection(3))
    expect(copy.get(LIGHT_BLOCKS_PER_SECTION + 77)).toBe(3)
    expect(column.get(LIGHT_BLOCKS_PER_SECTION + 77)).toBe(varied[77])
  })

  it('stays shared when it is given the same light again', () => {
    const column = LightColumn.empty(2)
    const first = packLightSection(varied, 0)
    column.setSection(0, first)
    column.setSection(0, packLightSection(varied, 0))
    expect(column.getSection(0)).toBe(first)
  })
})

describe('light shared with a prismarine column', () => {
  const makeColumn = (version: string) => {
    const Chunk = Chunks(version) as any
    const column = new Chunk(undefined)
    column.setSkyLight(new Vec3(0, 32, 0), 1)
    const sections = column.skyLightSections as unknown[]
    return { column, section: sections.find(section => section !== null) as { data: Uint32Array } }
  }
  const at = (i: number) => new Vec3(i & 15, 32 + (i >> 8), (i >> 4) & 15)

  it.each(['1.14.4', '1.15.2', '1.16.5', '1.17.1', '1.18.2', '1.21.4'])('%s reads the shared array and copies it before a write', version => {
    const { column, section } = makeColumn(version)
    const light = packLightSection(varied, 0)
    expect(shareLightWithPrismarineSection(section, light)).toBe(true)
    expect(section.data).toBe(light)
    for (let i = 0; i < LIGHT_BLOCKS_PER_SECTION; i++) expect(column.getSkyLight(at(i))).toBe(varied[i])

    const before = light.slice()
    column.setSkyLight(at(100), 9)
    column.setSkyLight(at(101), 2)
    expect(column.getSkyLight(at(100))).toBe(9)
    expect(column.getSkyLight(at(101))).toBe(2)
    expect(column.getSkyLight(at(102))).toBe(varied[102])
    expect(light).toEqual(before)
    expect(section.data).not.toBe(light)
  })

  it('leaves other storage alone', () => {
    expect(shareLightWithPrismarineSection(undefined, uniformLightSection(1))).toBe(false)
    expect(shareLightWithPrismarineSection(null, uniformLightSection(1))).toBe(false)
    expect(shareLightWithPrismarineSection({ data: new Uint32Array(512), bitsPerValue: 5, set() {} }, uniformLightSection(1))).toBe(false)
  })
})
