import type { BlockEntityMetadata } from './blockEntityMetadata'
import type { SHADER_CUBES_FORMAT_VERSION } from './shaderCubeFormat'

export const SECTION_HEIGHT = 16

export const defaultMesherConfig = {
  version: '',
  worldMaxY: 256,
  worldMinY: 0,
  enableLighting: true,
  smoothLighting: true,
  shadingTheme: 'high-contrast' as 'vanilla' | 'high-contrast',
  cardinalLight: 'default' as string,
  debugModelVariant: undefined as undefined | number[],
  clipWorldBelowY: undefined as undefined | number,
  disableBlockEntityTextures: false,
  /** Full cubes go to the cube shaders, 16 bytes a face. */
  shaderCubeBlocks: false,
  /** Leaves, grass blocks and glass too (needs a cube material that discards transparent texels in order). */
  shaderCubeCutout: false
}

export type CustomBlockModels = {
  [blockPosKey: string]: string // blockPosKey is "x,y,z" -> model name
}

export type MesherConfig = typeof defaultMesherConfig

/** Quads in the vertex format: four corners each, and six indices. */
export type MesherGeometryBucketData = {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  skyLights: Float32Array
  blockLights: Float32Array
  uvs: Float32Array
  indices: Uint32Array | Uint16Array
}

/** Water is counted down to 16 blocks, so that it fits into a byte. */
export const WATER_DEPTH_SCALE = 15

/** Everything there is to draw of one section. */
export type MesherGeometryOutput = MesherGeometryBucketData &
  BlockEntityMetadata & {
    /** World position of the middle of the section, the vertices are counted from it. */
    sx: number
    sy: number
    sz: number
    /** How many blocks can be seen. */
    blocksCount: number
    /** Drawn after everything else: water, stained glass, ice. */
    blend?: MesherGeometryBucketData & {
      /**
       * Of the corners of the water, which comes first: how deep it is there, in 1/`WATER_DEPTH_SCALE` of a block. Only its surface seen
       * from above has a depth, the corners of the other faces have 0. Not there without water.
       */
      waterDepths?: Uint8Array
    }
    /** Faces for the cube shaders. */
    shaderCubes?: {
      words: Uint32Array
      count: number
      formatVersion: typeof SHADER_CUBES_FORMAT_VERSION
    }
    /** Which sides can be seen from which others through the section (`packVisibilitySet`), for Smart Cull. */
    visibilitySet?: number
  }

export type BlockStateModelInfo = {
  cacheKey: string
  issues: string[]
  modelNames: string[]
  conditions: string[]
}

export const getBlockAssetsCacheKey = (stateId: number, modelNameOverride?: string) => {
  return modelNameOverride ? `${stateId}:${modelNameOverride}` : String(stateId)
}
