import MinecraftData from 'minecraft-data'
import blocksAtlases from 'mc-assets/dist/blocksAtlases.json'
import blockStatesModels from 'mc-assets/dist/blockStatesModels.json'
import { BlockTrait, blocksOf, getBlockTraits } from '../mesher-shared/blockTraits'
import {
  type CustomBlockModels,
  defaultMesherConfig,
  type MesherConfig,
  type MesherGeometryBucketData,
  type MesherGeometryOutput
} from '../mesher-shared/shared'
import { SHADER_CUBES_WORDS_PER_FACE, WORD0, WORD2 } from '../mesher-shared/shaderCubeFormat'
import { SectionMesher } from './sectionMesher'
import { SIDES, type SideName } from './sides'
import { cellAt, type MeshSnapshot, neighbourBit, SNAPSHOT_SIZE } from './snapshot'
import { loadTestWasm } from './testWorld'

/** Helpers of the tests of `SectionMesher`: one section put together by hand, and its geometry in a form that is easy to check. */

type Properties = Record<string, string | number | boolean>

const statesByText = new Map<string, number>()

/** The state with these properties, the others are those of the default state. 1.13 and later. */
export const stateOf = (version: string, name: string, properties: Properties = {}): number => {
  const text = `${version} ${name} ${JSON.stringify(properties)}`
  let state = statesByText.get(text)
  if (state === undefined) {
    const block = MinecraftData(version).blocksByName[name]
    if (!block) throw new Error(`${version} has no ${name}`)
    const { fromState } = blocksOf(version)
    const propertiesOf = (state: number) => fromState(state).getProperties()
    const wanted = Object.entries({ ...propertiesOf(block.defaultState!), ...properties })
    state = block.minStateId!
    while (!wanted.every(([key, value]) => String(propertiesOf(state!)[key]) === String(value))) {
      if (++state > block.maxStateId!) throw new Error(`No ${text}`)
    }
    statesByText.set(text, state)
  }
  return state
}

const MIDDLE = 8

/** A section of air under the open sky, and one block around it. */
export class TestSection {
  readonly snapshot: MeshSnapshot = {
    sx: 0,
    sy: 0,
    sz: 0,
    revision: 1,
    states: new Uint16Array(SNAPSHOT_SIZE ** 3),
    light: new Uint8Array(SNAPSHOT_SIZE ** 3).fill(0xf0),
    biomes: Uint16Array.of(1),
    waterBelow: new Uint8Array(0),
    missingColumns: 0
  }

  constructor(readonly version: string) {}

  /** Light does not get into opaque blocks. Coordinates -1..16. */
  set(x: number, y: number, z: number, block: string | number, properties?: Properties): this {
    const state = typeof block === 'number' ? block : stateOf(this.version, block, properties)
    const cell = cellAt(x, y, z)
    this.snapshot.states[cell] = state
    if (getBlockTraits(this.version)[state]! & BlockTrait.occluding) this.snapshot.light[cell] = 0
    return this
  }

  setLight(x: number, y: number, z: number, light: { block: number; sky: number }): this {
    this.snapshot.light[cellAt(x, y, z)] = light.block | (light.sky << 4)
    return this
  }

  removeColumn(dx: number, dz: number): this {
    for (const dy of [-1, 0, 1]) this.snapshot.missingColumns |= neighbourBit(dx, dy, dz)
    return this
  }
}

let wasm: Awaited<ReturnType<typeof loadTestWasm>>
const meshers = new Map<string, SectionMesher>()

export const prepareMesher = async () => {
  wasm = await loadTestWasm()
}

/** The one with the vertex format for everything, unless `config` says otherwise. */
export const mesherOf = (version: string, config: Partial<MesherConfig> = {}): SectionMesher => {
  const key = version + JSON.stringify(config)
  let mesher = meshers.get(key)
  if (!mesher) {
    mesher = new SectionMesher(wasm, {
      version,
      blockstatesModels: blockStatesModels,
      blocksAtlas: blocksAtlases as any,
      config: { ...defaultMesherConfig, version, shaderCubeBlocks: false, shaderCubeCutout: false, ...config }
    })
    meshers.set(key, mesher)
  }
  return mesher
}

export const meshOf = (section: TestSection, config?: Partial<MesherConfig>, customModels?: CustomBlockModels): MesherGeometryOutput =>
  mesherOf(section.version, config).mesh(section.snapshot, customModels)

export type Corner = { position: number[]; uv: number[]; color: number[]; block: number; sky: number }

export type Quad = {
  /** From the low corner of the section, 0 to 16. */
  min: number[]
  max: number[]
  normal: number[]
  corners: Corner[]
  /** Its six indices, counted from its first corner. */
  order: number[]
}

export const quadsOf = (bucket: MesherGeometryBucketData | undefined): Quad[] => {
  if (!bucket) return []
  return Array.from({ length: bucket.positions.length / 12 }, (_, quad) => {
    const corners = [0, 1, 2, 3].map(corner => {
      const at = quad * 4 + corner
      return {
        position: Array.from(bucket.positions.slice(at * 3, at * 3 + 3), value => value + MIDDLE),
        uv: Array.from(bucket.uvs.slice(at * 2, at * 2 + 2)),
        color: Array.from(bucket.colors.slice(at * 3, at * 3 + 3)),
        block: bucket.blockLights[at]!,
        sky: bucket.skyLights[at]!
      }
    })
    const extreme = (pick: (...values: number[]) => number) => [0, 1, 2].map(axis => pick(...corners.map(corner => corner.position[axis]!)))
    return {
      min: extreme(Math.min),
      max: extreme(Math.max),
      normal: Array.from(bucket.normals.slice(quad * 12, quad * 12 + 3), value => Math.round(value * 1000) / 1000 + 0),
      corners,
      order: Array.from(bucket.indices.slice(quad * 6, quad * 6 + 6), index => index - quad * 4)
    }
  })
}

/** A face of the cube shaders, taken out of its four words. */
export type CubeFace = {
  block: [x: number, y: number, z: number]
  side: SideName
  tile: number
  /** Index in `tintColors`. */
  tint: number
  flipU: boolean
  flipV: boolean
  /** Of the corners in the order of `SIDES`, not in the one of the shader. */
  shading: number[]
  blockLight: number[]
  skyLight: number[]
  isCut: boolean
}

export const cubeFacesOf = ({ shaderCubes }: Pick<MesherGeometryOutput, 'shaderCubes'>): CubeFace[] => {
  if (!shaderCubes) return []
  const { words, count } = shaderCubes
  return Array.from({ length: count }, (_, face) => {
    const [first, light, third] = words.subarray(face * SHADER_CUBES_WORDS_PER_FACE) as unknown as [number, number, number]
    const side = (first >>> WORD0.FACE_SHIFT) & 7
    // the shaders count the corners of the south and north side from the opposite one
    const corners = side >= 4 ? [2, 3, 0, 1] : [0, 1, 2, 3]
    return {
      block: [first & 15, (first >>> WORD0.LY_SHIFT) & 15, (first >>> WORD0.LZ_SHIFT) & 15],
      side: SIDES[side]!.name,
      tile: third & ((1 << WORD2.TEX_INDEX_BITS) - 1),
      tint: (first >>> WORD0.TINT_SHIFT) & 0xff,
      flipU: third >>> WORD2.FLIP_U_SHIFT === 1,
      flipV: first >>> WORD0.FLIP_V_SHIFT === 1,
      shading: corners.map(corner => (first >>> (WORD0.AO_SHIFT + corner * WORD0.AO_BITS_PER_CORNER)) & 3),
      blockLight: corners.map(corner => (light >>> (corner * 8)) & 15),
      skyLight: corners.map(corner => (light >>> (corner * 8 + 4)) & 15),
      isCut: ((third >>> WORD2.DIAGONAL_FLAG_SHIFT) & 1) === 1
    }
  })
}

/** Of all kinds. Water and lava have two for each side, one of them is seen from below. */
export const countFaces = (geometry: MesherGeometryOutput) => quadsOf(geometry).length + quadsOf(geometry.blend).length + (geometry.shaderCubes?.count ?? 0)
