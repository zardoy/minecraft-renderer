import { BlockType } from '../playground/shared'
import { SHADER_CUBES_FORMAT_VERSION } from './shaderCubeFormat'

export const SECTION_HEIGHT = 16

// only here for easier testing
export const defaultMesherConfig = {
  version: '',
  worldMaxY: 256,
  worldMinY: 0,
  enableLighting: true,
  skyLight: 15,
  smoothLighting: true,
  shadingTheme: 'high-contrast' as 'vanilla' | 'high-contrast',
  cardinalLight: 'default' as string,
  outputFormat: 'threeJs' as 'threeJs' | 'webgpu',
  // textureSize: 1024, // for testing
  debugModelVariant: undefined as undefined | number[],
  clipWorldBelowY: undefined as undefined | number,
  disableBlockEntityTextures: false,
  disableConversionCache: false,
  /** Pack eligible full-cube faces as GPU-instanced shader words during WASM post-processing. */
  shaderCubeBlocks: false,
  /** Pack the full-block faces of leaves and grass blocks that way too (needs a cube material that discards transparent texels in order). */
  shaderCubeCutout: false
}

export type CustomBlockModels = {
  [blockPosKey: string]: string // blockPosKey is "x,y,z" -> model name
}

export type MesherConfig = typeof defaultMesherConfig

/** Vertex/index arrays for one opaque or blend geometry bucket. */
export type MesherGeometryBucketData = {
  positions: Float32Array
  normals: Float32Array
  colors: Float32Array
  skyLights: Float32Array
  blockLights: Float32Array
  uvs: Float32Array
  indices: Uint32Array | Uint16Array
}

export type MesherGeometryOutput = {
  sectionYNumber: number
  chunkKey: string
  sectionStartY: number
  sectionEndY: number
  sectionStartX: number
  sectionEndX: number
  sectionStartZ: number
  sectionEndZ: number
  // three.js
  sx: number
  sy: number
  sz: number
  // resulting: float32array
  positions: any
  normals: any
  colors: any
  skyLights: any
  blockLights: any
  uvs: any
  /** Per-section blend geometry (water, lava, stained glass, ice, etc.). */
  blend?: MesherGeometryBucketData

  indices: Uint32Array | Uint16Array | number[]
  indicesCount: number
  using32Array: boolean
  tiles: Record<string, BlockType>
  heads: Record<string, any>
  signs: Record<string, any>
  banners: Record<string, any>
  // isFull: boolean
  hadErrors: boolean
  blocksCount: number
  customBlockModels?: CustomBlockModels
  /** GPU-instanced full-cube faces packed by the mesher; consumed by ChunkMeshManager. */
  shaderCubes?: {
    words: Uint32Array
    count: number
    formatVersion: typeof SHADER_CUBES_FORMAT_VERSION
  }
  /** Packed VisibilitySet (36 bits) for section occlusion / smart cull. */
  visibilitySet?: number
}

export type MeshGeometryMode = 'owner' | 'legacyBootstrap'

export type MesherGeometryVersionFields = {
  sessionEpoch?: number
  columnIncarnation?: number
  requestId?: number
  topologyRevision?: number
  lightPublicationVersion?: number
  worldGeneration?: number
  neighborTopologyRevisions?: Array<{ key: string; topologyRevision: number }>
  meshMode?: MeshGeometryMode
  clientLightRequestId?: number
  clientLightEditSeq?: number
  clientLightSessionEpoch?: number
}

export type MesherWorkerDirtyMessage = {
  type: 'dirty'
  x: number
  y: number
  z: number
  value?: boolean
  config?: MesherConfig
} & MesherGeometryVersionFields

export type MesherWorkerOwnerPublicationMessage = {
  type: 'applyOwnerLightPublication'
  worldGeneration: number
  publicationVersion: number
  sessionEpoch?: number
  sections: Array<{ sx: number; sy: number; sz: number; blockLight: Uint8Array; skyLight?: Uint8Array }>
}

export type MesherWorkerRevertOwnerMessage = {
  type: 'revertOwnerLightToIncoming'
  sessionEpoch: number
  worldGeneration: number
}

export type MesherWorkerOwnerFenceMessage = {
  type: 'setOwnerAcceptFence'
  sessionEpoch: number
  rejectOwnerPublications: boolean
}

export interface MesherMainEvents {
  geometry: { type: 'geometry'; key: string; geometry: MesherGeometryOutput; workerIndex: number } & MesherGeometryVersionFields
  sectionFinished: {
    type: 'sectionFinished'
    key: string
    workerIndex: number
    processTime?: number
    pre?: number
    wasm?: number
    post?: number
    // Pre-stage substages (added for column-mode perf instrumentation).
    // All times in ms. `preNeighborConvert` is a SUM across neighbors;
    // divide by `preNeighborCount` for per-neighbor average.
    preTargetConvert?: number
    preNeighborConvert?: number
    preNeighborCount?: number
    preTypedArrayBuild?: number
    preOther?: number
    // Per-event counts for the column-mode conversion cache.
    preCacheHits?: number
    preCacheMisses?: number
    preWasmParseHits?: number
    preWasmParseMisses?: number
    chunkCount?: number
    worldColumns3x3?: number
    parsedCache3x3?: number
    columnMeshPath?: string
  }
  neighborDataArrived: { type: 'neighborDataArrived'; x: number; z: number; workerIndex: number }
  blockStateModelInfo: { type: 'blockStateModelInfo'; info: Record<string, BlockStateModelInfo> }
  heightmap: { type: 'heightmap'; key: string; heightmap: Int16Array }
  /** Reply to `{ type: 'mc-web-ping', t?, workerIndex? }` from the main thread (not batched in worker). */
  mcWebPong: { type: 'mc-web-pong'; workerIndex: number; t?: number; recvAt?: number }
}

export type MesherMainEvent = MesherMainEvents[keyof MesherMainEvents]

export type HighestBlockInfo = { y: number; stateId: number | undefined; biomeId: number | undefined }

export type BlockStateModelInfo = {
  cacheKey: string
  issues: string[]
  modelNames: string[]
  conditions: string[]
}

export const getBlockAssetsCacheKey = (stateId: number, modelNameOverride?: string) => {
  return modelNameOverride ? `${stateId}:${modelNameOverride}` : String(stateId)
}
