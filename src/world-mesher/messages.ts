import type { BlockStateModelInfo, CustomBlockModels, MesherConfig, MesherGeometryOutput } from '../mesher-shared/shared'
import type { MeshSnapshot } from './snapshot'

/**
 * How the parts of the renderer that turn the world into geometry talk to each other:
 *
 *     page  ── chunks, block changes, camera ──▶  world worker  ── one snapshot per job ──▶  mesh workers
 *       ▲────────── empty sections, heightmaps ───────┘                                          │
 *       └──────────────────────── geometry, land beyond the render distance ─────────────────────┘
 *
 * - The world worker has the only copy of the blocks and the light and decides what is meshed when.
 * - A mesh worker keeps nothing between jobs but the block models. Any worker can do any job.
 * - Results carry the revision of the snapshot they were made of. The newest one wins, nothing else is compared.
 * - Every world (join, dimension change, reload) has a new id. Whatever still comes from an older one is thrown away.
 *
 * Section and chunk coordinates are blocks / 16.
 */

export const WORLD_WORKER_SCRIPT = 'worldWorker.js'
export const MESH_WORKER_SCRIPT = 'mesherWasm.js'

/** Sent by `preloadMesherWorkerScript` to see that a worker script can run at all. */
export type WorkerPing = { type: 'mc-web-ping'; t?: number }

export const answerPing = (scope: DedicatedWorkerGlobalScope, message: { type: string }): boolean => {
  if (message.type !== 'mc-web-ping') return false
  scope.postMessage({ type: 'mc-web-pong', workerIndex: 0, t: (message as WorkerPing).t, recvAt: performance.now() })
  return true
}

export type LightTableData = { emission: Uint8Array; opacity: Uint8Array; faces: Uint32Array }

/** Everything that decides how bright a whole world is, in one place (F3 shows it). */
export type WorldLightOptions = {
  hasSkyLight: boolean
  /** Off: light is always calculated here. */
  useServerLight: boolean
  /** 1.14 - 1.17: a column without light waits for a light packet. */
  lightHasOwnPackets: boolean
  /** Missing: light only comes from the server, and what it does not say is as bright as outside. */
  tables?: LightTableData
}

export type WorldOptions = {
  id: number
  minY: number
  height: number
  /** Sections below this one are not meshed. */
  lowestSection: number
  light: WorldLightOptions
  /** Of every block state, see `getBlockTraits`. */
  blockTraits: Uint8Array
}

export type PageToWorld =
  /** Throws the old world away. */
  | { type: 'world'; options: WorldOptions }
  /** New chunk, or a loaded one again with other blocks or light. `words`: see `packColumn`. */
  | { type: 'column'; cx: number; cz: number; words: Uint32Array; customModels?: CustomBlockModels }
  | { type: 'unload'; cx: number; cz: number }
  /** A chunk beyond the render distance: only what it looks like from far away is kept (while land is on). */
  | { type: 'farColumn'; cx: number; cz: number; words: Uint32Array }
  /** x, y, z, state, x, ... What changed together is shown together. */
  | { type: 'blocks'; blocks: Int32Array }
  | { type: 'customModels'; cx: number; cz: number; models: CustomBlockModels; sy: number }
  /** Position in blocks, render distance in chunks. */
  | { type: 'camera'; x: number; y: number; z: number; distance: number }
  /** Sections the page wants to know the light (and the blocks) of from now on, all others are forgotten. */
  | { type: 'watch'; light: SectionId[]; blocks: SectionId[] }
  | { type: 'meshWorker'; index: number; port: MessagePort }
  | { type: 'meshWorkerGone'; index: number }
  /** Mesh workers get new models or settings. Jobs wait until they have them, then everything is meshed again. */
  | { type: 'setup'; setup: number }
  /** On: what every chunk looks like from far away is kept from now on and sent, see `LandResult`. Off: it is forgotten. */
  | { type: 'land'; on: boolean }
  /** The page needs the land of these chunks (cx, cz, cx, ...). What is not known (`landUnknown`) comes as soon as it is. */
  | { type: 'landWanted'; chunks: Int32Array }
  /** What nobody has seen yet, as the world generator says. What is known by now stays as it is. */
  | { type: 'generatedLand'; world: number; land: LandChunks }

/**
 * What some chunks look like from far away: 256 block columns per chunk, x + z * 16. The crown of a tree is apart from what is below it, the
 * trunk or the ground.
 */
export type LandChunks = {
  /** cx, cz, cx, ... */
  chunks: Int32Array
  states: Uint16Array
  biomes: Uint16Array
  /** World y above the block, `NO_LAND` where there is none. */
  tops: Int16Array
  crownStates: Uint16Array
  /** World y above the crown, `NO_LAND` where there is none. */
  crownTops: Int16Array
  /** World y of its lower side. */
  crownLows: Int16Array
}

export const NO_LAND = -32_768

/** To hand over instead of copying. */
export const landBuffers = (land: LandChunks): ArrayBuffer[] =>
  Object.values(land)
    .filter(value => ArrayBuffer.isView(value))
    .map(({ buffer }) => buffer as ArrayBuffer)

/** "sx,sy,sz" */
export type SectionId = string

export type WorldStats = {
  columns: number
  litByServer: number
  calculated: number
  /** Columns that waited for a light packet in vain. */
  lightGaveUp: number
  editsRelit: number
  jobs: number
  emptySections: number
  /** Sections that still have to be meshed. */
  waiting: number
  /** Jobs that are at the mesh workers now. */
  running: number
  /** Chunks whose look from far away is known. */
  landChunks: number
  memoryBytes: number
}

export type WorldToPage =
  /** Sections without anything to draw: sx, sy, sz, revision, group, group size, sx, ... */
  | { type: 'empty'; world: number; sections: Int32Array }
  /** World y of the highest visible block, x + z * 16, -32768 where there is none. */
  | { type: 'heightmap'; world: number; cx: number; cz: number; heightmap: Int16Array }
  /** A watched section: at the start and after every change. Light: one entry when it is the same everywhere. */
  | { type: 'section'; world: number; section: SectionId; light?: Uint8Array; blocks?: Uint16Array }
  /** The page wanted the land of these chunks, but they were never loaded. */
  | { type: 'landUnknown'; world: number; chunks: Int32Array }
  | { type: 'stats'; world: number; stats: WorldStats }
  /** Something is wrong with one message, the world goes on. */
  | { type: 'problem'; message: string }
  /** The worker cannot go on, it has to be replaced. */
  | { type: 'broken'; message: string }

export type MeshJob = {
  type: 'job'
  world: number
  setup: number
  /** Results of one group are shown in the same frame, 0: no group. */
  group: number
  groupSize: number
  snapshot: MeshSnapshot
  /** Of the chunk the section is in. */
  customModels?: CustomBlockModels
}

/** The mesh worker finds the colours. */
export type LandJob = LandChunks & {
  type: 'land'
  world: number
  setup: number
  /** Above the block: block light in the low half, sky light in the high half. */
  light: Uint8Array
  crownLight: Uint8Array
}

export type MeshToWorld =
  /** Ready for jobs with this setup. */
  { type: 'ready'; setup: number } | { type: 'done'; sx: number; sy: number; sz: number } | { type: 'landDone' }

export type MeshSetup = {
  type: 'setup'
  setup: number
  version: string
  mcData: Record<string, unknown>
  blockstatesModels: unknown
  blocksAtlas: { latest: unknown }
  config: MesherConfig
  /** Average colour of every tile of the blocks atlas, see `averageTiles`. Only there when land is drawn. */
  tileColors?: Uint8Array
}

export type PageToMesh = MeshSetup | { type: 'world'; port: MessagePort }

export type MeshResult = {
  type: 'geometry'
  world: number
  sx: number
  sy: number
  sz: number
  revision: number
  group: number
  groupSize: number
  /** Missing: the job failed. The section keeps what it shows. */
  geometry?: MesherGeometryOutput
  modelInfo?: Record<string, BlockStateModelInfo>
  /** Time the job took, for the statistics. */
  ms: number
}

/** `LAND_WORDS` per chunk, in the format of the far land (`farLandCells.ts`). */
export type LandResult = { type: 'land'; world: number; setup: number; chunks: Int32Array; cells: Uint32Array }

export type MeshToPage =
  | MeshResult
  | LandResult
  /** The worker cannot go on, it has to be replaced. What it was working on is reported before. */
  | { type: 'broken'; message: string }
