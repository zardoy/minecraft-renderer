import { Vec3 } from 'vec3'
import { setClientLightProbePositions } from '../../lighting/debug/clientLightProbe'
import { convertChunkToWasm, getBlockMeta, getGlobalPaletteBits, type ChunkConversionResult } from '../bridge/convertChunk'
import { extractColumnHeightmap, splitColumnWasmOutputToSections } from '../bridge/render-from-wasm'
import { createGeometryIndexArray } from '../bridge/geometryIndices'
import { setBlockStatesData as setMesherData } from '../../mesher-shared/models'
import { defaultMesherConfig, type MesherGeometryOutput, SECTION_HEIGHT } from '../../mesher-shared/shared'
import { SHADER_CUBES_FORMAT_VERSION } from '../../mesher-shared/shaderCubeFormat'
import { packVisibilitySet, VISIBILITY_SET_ALL_TRUE } from '../../mesher-shared/visibilitySet'
import { VisGraph } from '../../mesher-shared/visGraph'
import { worldColumnKey, World } from '../../mesher-shared/world'
import { handleGetHeightmap, EMPTY_COLUMN_HEIGHTMAP_SENTINEL } from '../../mesher-shared/computeHeightmap'
import { collectBlockEntityMetadata, type SignMeta, type HeadMeta, type BannerMeta } from '../../mesher-shared/blockEntityMetadata'
import { SectionRequestTracker } from './mesherWasmRequestTracker'
import { dropRawMapChunkOnLightOnlyReload, sectionYsForLightColumnDirty } from './mesherWasmLightDirty'
import { applyOwnerPublicationToColumnCaches, applyRawLightPacketToCaches, ownerDeltaSectionWorldYs, revertDisplayToIncoming } from './mesherWasmOwnerLight'
import { INITIAL_TOPOLOGY_REVISION, snapshotMeshVersions, validateOwnerPublicationMessage } from '../../lighting/versioning/clientLightVersions'
import { provenMeshLightVersion } from './mesherLightDependencies'
import { BULK_MESH_INTERVAL_MS, createMeshTickScheduler } from './mesherWasmTickSchedule'
import {
  displayLightColumn,
  overlayDisplayLight,
  isLightSectionPresent,
  parsedUpdateLightFromWasm,
  worldSectionMaskBit,
  type UpdateLightColumnCache
} from './mesherWasmLightMerge'
import { LIGHT_BLOCKS_PER_SECTION, shareLightWithPrismarineSection, type LightSection } from './lightColumn'
import {
  CONVERSION_CACHE_LIMIT,
  clearConversionCache,
  getOrConvertColumn,
  invalidateConversion,
  patchConversionBlock,
  setConversionCacheLimit
} from './mesherWasmConversionCache'
import { beginTickWasmParseCache, endTickWasmParseCache, getOrConvertTickWasmParse } from './mesherWasmTickParseCache'
import { clearTopologyPostCache, clearTopologyPostCacheColumn, getOrComputeTopologyPost } from './mesherWasmTopologyPostCache'
import { selectColumnGroupsForTick } from './mesherWasmColumnTickSelect'
import { PendingChunkBuffer } from './mesherWasmChunkBuffer'
import { fingerprintGeometry, SentGeometryTracker } from './sentGeometry'
import {
  PendingNeighborHealTracker,
  SIDE_NEIGHBOR_OFFSETS,
  collectChunksForColumnUnion,
  columnDataAvailable,
  countParsedCache3x3,
  countWorldColumns3x3,
  type PacketCaches
} from './mesherWasmNeighborhood'
import {
  CLIENT_LIGHT_TRACE_MESSAGE,
  armClientLightTrace,
  enableClientLightTrace,
  isClientLightTraceArmed,
  isClientLightTraceEnabled,
  postClientLightTrace
} from '../../lighting/debug/clientLightTrace'
import { getWasmMesherBinaryUrl } from '../wasmBinaryUrl'

let wasm: typeof import('../runtime-build/wasm_mesher.js') | null = null
let wasmInitialized = false
let wasmReady = false // true ONLY after wasm.default() instantiates the module; gates light-packet parsing

// Pending raw `update_light` packets that arrived before WASM finished
// loading. Parsed and drained once `initWasm` resolves. Without this queue
// the very first batch of chunks (~40-50 in our smoke test) lose their
// real lighting and fall back to fill(15) — which makes shadowed areas
// (under trees, cliff edges) look brighter than vanilla, and after the
// renderer interpolates with neighbour chunks that DO have real light,
// the seams look like "local night".
const pendingUpdateLightV17: Array<{ rawPacket: Uint8Array; numSections: number }> = []
// Separate v16 pending queue so 1.16 update_light packets that arrive
// before WASM is initialised land in the v16 light cache (not v17) on
// drain — the mesh hot path looks them up per protocol family.
const pendingUpdateLightV16: Array<{ rawPacket: Uint8Array }> = []

function processUpdateLightV17(rawPacket: Uint8Array, numSections: number): void {
  if (!wasmReady) {
    pendingUpdateLightV17.push({ rawPacket, numSections })
    return
  }
  try {
    const parsed: any = (wasm as any).parseUpdateLightV17(rawPacket, numSections)
    const x = (parsed.x as number) * 16
    const z = (parsed.z as number) * 16
    const key = rawCacheKey(x, z)
    const result = applyRawLightPacketToCaches({
      ownerOwnsColumn: ownerOwnedLightColumns.has(key),
      incoming: incomingUpdateLightV17Cache.get(key),
      display: updateLightV17Cache.get(key),
      parsed: parsedUpdateLightFromWasm(parsed, numSections)
    })
    incomingUpdateLightV17Cache.set(key, result.incoming)
    if (!result.dirtyDisplay || !result.display) return
    updateLightV17Cache.set(key, result.display)
    invalidateConversion(x, z)
    dirtyColumnSectionsForLightUpdate(x, z)
    const hadColumn = !!world?.getColumn(x, z)
    syncV17LightToColumn(x, z)
    if (!hadColumn) pendingLightDirtyColumns.add(rawCacheKey(x, z))
  } catch (err) {
    console.warn('[WASM Mesher] parseUpdateLightV17 failed:', err)
  }
}

// 1.16 update_light shares the wire format (and the WASM parser) with
// 1.17, but we keep a SEPARATE result cache to keep the two protocol
// families fully isolated — the mesh tick picks v16 vs v17 by which raw
// chunk cache has the entry, and crossing the streams could mismatch a
// stale 1.17 column with 1.16 light or vice versa during version switches.
function processUpdateLightV16(rawPacket: Uint8Array): void {
  if (!wasmReady) {
    pendingUpdateLightV16.push({ rawPacket })
    return
  }
  try {
    const parsed: any = (wasm as any).parseUpdateLightV17(rawPacket, 16)
    const x = (parsed.x as number) * 16
    const z = (parsed.z as number) * 16
    const key = rawCacheKey(x, z)
    const result = applyRawLightPacketToCaches({
      ownerOwnsColumn: ownerOwnedLightColumns.has(key),
      incoming: incomingUpdateLightV16Cache.get(key),
      display: updateLightV16Cache.get(key),
      parsed: parsedUpdateLightFromWasm(parsed, 16)
    })
    incomingUpdateLightV16Cache.set(key, result.incoming)
    if (!result.dirtyDisplay || !result.display) return
    updateLightV16Cache.set(key, result.display)
    invalidateConversion(x, z)
    dirtyColumnSectionsForLightUpdate(x, z)
  } catch (err) {
    console.warn('[WASM Mesher] parseUpdateLightV17 (v16) failed:', err)
  }
}

async function initWasm() {
  if (wasmInitialized) return
  try {
    wasmInitialized = true
    wasm = await import('../runtime-build/wasm_mesher.js')
    ;(await wasm.default(getWasmMesherBinaryUrl())) as any
    wasmReady = true // instance is now usable; drained packets below will pass the guard

    if (pendingUpdateLightV17.length > 0) {
      console.log('[WASM Mesher] draining', pendingUpdateLightV17.length, 'pending update_light v17 packets')
      const queue = pendingUpdateLightV17.splice(0, pendingUpdateLightV17.length)
      for (const item of queue) processUpdateLightV17(item.rawPacket, item.numSections)
    }

    if (pendingUpdateLightV16.length > 0) {
      console.log('[WASM Mesher] draining', pendingUpdateLightV16.length, 'pending update_light v16 packets')
      const queue = pendingUpdateLightV16.splice(0, pendingUpdateLightV16.length)
      for (const item of queue) processUpdateLightV16(item.rawPacket)
    }
  } catch (err) {
    console.error('[WASM Mesher] Failed to initialize WASM mesher — block lighting may stay at full brightness:', err)
    wasmInitialized = true // Don't try to initialize again
    // Don't throw - allow worker to continue without WASM (will fail on first use)
  }
}

globalThis.structuredClone ??= value => JSON.parse(JSON.stringify(value))

if (globalThis.module && module.require) {
  // If we are in a node environment, we need to fake some env variables
  const r = module.require
  const { parentPort } = r('worker_threads')
  global.self = parentPort
  global.postMessage = (value, transferList) => {
    parentPort.postMessage(value, transferList)
  }
  global.performance = r('perf_hooks').performance
}

let workerIndex = 0
let config = defaultMesherConfig
let version = '1.16.5'
let world: World // chunkKey -> chunk data
let dirtySections = new Map<string, number>()
let viewerChunk: { x: number; z: number } | null = null
const urgentSections = new Set<string>()
const dirtyLightMeta = new Map<string, { lightPublicationVersion?: number; worldGeneration?: number }>()
const dirtyTraceMeta = new Map<string, { clientLightRequestId?: number; clientLightEditSeq?: number; clientLightSessionEpoch?: number }>()
const dirtyVersionMeta = new Map<
  string,
  {
    sessionEpoch?: number
    columnIncarnation?: number
    requestId?: number
    topologyRevision?: number
    neighborTopologyRevisions?: Array<{ key: string; topologyRevision: number }>
  }
>()
const appliedOwnerLightVersion = new Map<string, number>()
const columnIncarnation = new Map<string, number>()
let ownerSessionEpoch = 0
let rejectOwnerPublications = false
// Kept in sync with `dirtySections` so column mode can filter outgoing
// geometry/sectionFinished events to only the section keys requested by the
// main thread, even though a full-column WASM call may generate more data.
const requestTracker = new SectionRequestTracker()
let allDataReady = false

function sectionKey(x: number, y: number, z: number) {
  return `${x},${y},${z}`
}

const batchMessagesLimit = 100

let queuedMessages: any[] = []
let queueWaiting = false
const postMessage = (data: any, transferList: any[] = []) => {
  queuedMessages.push({ data, transferList })
  if (queuedMessages.length > batchMessagesLimit) {
    drainQueue(0, batchMessagesLimit)
  }
  if (queueWaiting) return
  queueWaiting = true
  setTimeout(() => {
    queueWaiting = false
    drainQueue(0, queuedMessages.length)
  })
}

const postTrace = (message: { type: typeof CLIENT_LIGHT_TRACE_MESSAGE; events?: unknown; event?: unknown }) => {
  global.postMessage(message)
}

function drainQueue(from: number, to: number) {
  const messages = queuedMessages.slice(from, to)
  const remaining = queuedMessages.length - to
  if (isClientLightTraceEnabled() && isClientLightTraceArmed()) {
    postClientLightTrace(postTrace, {
      phase: 'mesherFlush',
      queueDepth: remaining
    })
  }
  global.postMessage(
    messages.map(m => m.data),
    messages.flatMap(m => m.transferList) as unknown as string
  )
  queuedMessages = queuedMessages.slice(to)
}

// Single emit point for `sectionFinished`. Consumes one pending request from
// `requestTracker` and posts via the existing batched `postMessage` queue.
//
// Column-mode is the ONLY WASM path now: an emit for a non-requested key is a
// contract violation (`WorldRendererCommon` would throw on the main thread)
// and we surface it via `console.warn` so it shows up in dev/CI without
// killing the worker.
const emitSectionFinished = (payload: { type: 'sectionFinished'; key: string } & Record<string, any>) => {
  const consumed = requestTracker.consumeOne(payload.key)
  if (!consumed) {
    console.warn(`[WASM Mesher] sectionFinished for non-requested key ${payload.key} (column-mode contract violation)`)
  }
  postMessage(payload)
}

let hadDirty = false
function setSectionDirty(pos: Vec3, value = true) {
  if (hadDirty) return

  // hadDirty = true
  const x = Math.floor(pos.x / 16) * 16
  const sectionHeight = getSectionHeight()
  const y = Math.floor(pos.y / sectionHeight) * sectionHeight
  const z = Math.floor(pos.z / 16) * 16
  const key = sectionKey(x, y, z)
  if (!value) {
    dirtySections.delete(key)
    // The main thread waits for a sectionFinished response to dirty=false too.
    // Record + consume it so request accounting stays balanced.
    requestTracker.addRequest(key)
    emitSectionFinished({ type: 'sectionFinished', key, workerIndex })
    return
  }

  // Check if we have the chunk for this section
  const chunk = world?.getColumn(x, z)
  if (chunk?.getSection(pos)) {
    dirtySections.set(key, (dirtySections.get(key) || 0) + 1)
    requestTracker.addRequest(key)
  } else {
    // Missing chunks still owe the main thread a sectionFinished response.
    requestTracker.addRequest(key)
    emitSectionFinished({ type: 'sectionFinished', key, workerIndex })
  }
}

/** Re-mesh every section in a column after `update_light` updates the light cache. */
function dirtyColumnSectionsForLightUpdate(x: number, z: number) {
  const worldMinY = config?.worldMinY ?? 0
  const worldMaxY = config?.worldMaxY ?? 256
  for (const y of sectionYsForLightColumnDirty(worldMinY, worldMaxY, SECTION_HEIGHT)) {
    setSectionDirty(new Vec3(x, y, z))
  }
}

const softCleanup = () => {
  world = new World(world.config.version)
  globalThis.world = world
}

// Stage 3 (issue-15-wasm): cache of raw `map_chunk` packets keyed by
// `"x,z"`. Populated from the main thread (`setRawMapChunk` message), used
// to bypass the JS hot loop `convertChunkToWasm` for protocol >= 757
// (1.18+). Block updates / chunk unload invalidate entries so we fall back
// to the legacy column-walk path until the next `map_chunk` arrives.
interface RawMapChunkEntry {
  rawPacket: Uint8Array
  protocol: number
  numSections: number
}
const rawMapChunkCache = new Map<string, RawMapChunkEntry>()
const rawCacheKey = (x: number, z: number) => `${x},${z}`

// 1.17 path: pre-extracted section bytes + bit mask (mineflayer already
// did the cheap top-level packet parsing on the main thread).
interface ParsedV17Entry {
  protocol: number
  numSections: number
  maxBitsPerBlock: number
  chunkData: Uint8Array
  bitMapLoHi: Uint32Array
  biomes?: Int32Array
}
const parsedV17Cache = new Map<string, ParsedV17Entry>()

// 1.17 light arrives in a separate `update_light` packet. We parse it via
// WASM (`parseUpdateLightV17`) and cache per-block arrays keyed by the
// chunk origin — the next mesh tick of that column merges them in instead
// of the sky=15/block=0 fallback. May arrive before or after `map_chunk`.
const updateLightV17Cache = new Map<string, UpdateLightColumnCache>()
const incomingUpdateLightV17Cache = new Map<string, UpdateLightColumnCache>()
const ownerOwnedLightColumns = new Set<string>()

function takeGeometryVersionMeta(key: string, sx: number, sz: number, usedColumns: ReadonlySet<string>) {
  const lightMeta = dirtyLightMeta.get(key)
  dirtyLightMeta.delete(key)
  const traceMeta = dirtyTraceMeta.get(key)
  dirtyTraceMeta.delete(key)
  const job = dirtyVersionMeta.get(key)
  dirtyVersionMeta.delete(key)
  const columnKey = rawCacheKey(sx, sz)
  const owned = ownerOwnedLightColumns.has(columnKey)
  const lightPublicationVersion = provenMeshLightVersion({
    sx,
    sz,
    usedColumns,
    appliedVersionByColumn: appliedOwnerLightVersion
  })
  if (!job && !owned && !lightMeta && lightPublicationVersion === 0) return { ...traceMeta }
  const appliedLightMeta = { ...(lightMeta ?? {}) }
  delete appliedLightMeta.lightPublicationVersion
  return {
    ...appliedLightMeta,
    ...traceMeta,
    ...snapshotMeshVersions({
      sessionEpoch: job?.sessionEpoch ?? ownerSessionEpoch,
      columnIncarnation: columnIncarnation.get(columnKey) ?? job?.columnIncarnation ?? 1,
      requestId: job?.requestId ?? 0,
      topologyRevision: job?.topologyRevision ?? INITIAL_TOPOLOGY_REVISION,
      lightPublicationVersion,
      worldGeneration: lightMeta?.worldGeneration ?? 0,
      neighborTopologyRevisions: job?.neighborTopologyRevisions ?? [],
      meshMode: owned ? 'owner' : 'legacyBootstrap'
    })
  }
}

function displayCachedLight(entry: UpdateLightColumnCache | undefined): { skyLight: Uint8Array; blockLight: Uint8Array } | undefined {
  if (!entry) return undefined
  return {
    skyLight: displayLightColumn(entry, 'sky', config?.skyLight ?? 15),
    blockLight: displayLightColumn(entry, 'block', 0)
  }
}
/** Columns that received `update_light` before the worker column existed. */
const pendingLightDirtyColumns = new Set<string>()
const _syncLightPos = new Vec3(0, 0, 0)

function resolveUpdateLightV17Entry(
  x: number,
  z: number,
  chunk: any | undefined,
  worldMinY: number,
  worldMaxY: number
): { skyLight: Uint8Array; blockLight: Uint8Array } | undefined {
  const displayed = displayCachedLight(updateLightV17Cache.get(rawCacheKey(x, z)))
  if (displayed) return displayed
  if (!chunk) return undefined
  const { result } = getOrConvertColumn(x, z, chunk, version, worldMinY, worldMaxY, () => convertChunkToWasm(chunk, version, x, z, worldMinY, worldMaxY), chunk)
  return { blockLight: result.blockLight, skyLight: result.skyLight }
}

/** Give the worker prismarine column the cached light. The column reads the cached arrays, it does not hold a second copy. */
function syncV17LightToColumn(x: number, z: number, onlySectionWorldYs?: number[]): boolean {
  if (!world) return false
  const col = world.getColumn(x, z)
  const entry = updateLightV17Cache.get(rawCacheKey(x, z))
  if (!col || !entry) return false

  const minY = config?.worldMinY ?? 0
  const maxY = config?.worldMaxY ?? 256
  const numSections = Math.min(entry.numSections, Math.ceil((maxY - minY) / 16))
  const onlyYs = onlySectionWorldYs?.length ? new Set(onlySectionWorldYs) : null

  for (let sectionIndex = 0; sectionIndex < numSections; sectionIndex++) {
    const sectionY = minY + sectionIndex * 16
    if (onlyYs && !onlyYs.has(sectionY)) continue
    const maskBit = worldSectionMaskBit(sectionIndex)
    if (isLightSectionPresent(entry.blockPresent, maskBit)) syncLightSectionToColumn(col, 'block', sectionY, entry.blockLight.getSection(sectionIndex))
    if (isLightSectionPresent(entry.skyPresent, maskBit)) syncLightSectionToColumn(col, 'sky', sectionY, entry.skyLight.getSection(sectionIndex))
  }

  return true
}

function syncLightSectionToColumn(col: any, channel: 'sky' | 'block', sectionY: number, light: LightSection): void {
  const setLight = (value: number) => {
    if (channel === 'sky') col.setSkyLight(_syncLightPos, value)
    else col.setBlockLight(_syncLightPos, value)
  }
  const sections: unknown[] | undefined = channel === 'sky' ? col.skyLightSections : col.blockLightSections
  const lightSectionIndex = Math.floor((sectionY - (col.minY ?? 0)) / 16) + 1
  // Prismarine skips zero writes into null sections. Allocate through its
  // setters so masks remain correct; the real values follow below.
  if (sections?.[lightSectionIndex] === null) {
    _syncLightPos.set(0, sectionY, 0)
    setLight(1)
  }
  if (shareLightWithPrismarineSection(sections?.[lightSectionIndex], light)) return
  // light is stored inside the block sections (1.13 and older)
  for (let i = 0; i < LIGHT_BLOCKS_PER_SECTION; i++) {
    _syncLightPos.set(i & 15, sectionY + (i >> 8), (i >> 4) & 15)
    setLight((light[i >> 3]! >>> ((i & 7) * 4)) & 15)
  }
}

// 1.16 path: pre-extracted section bytes + bit mask. Bit mask in 1.16
// is a varint that fits in i32 (only 16 sections), so we accept it as a
// single number and widen to a [lo,hi]=[bitMap,0] u32 pair when calling
// the shared `parseChunkSectionsV16V17` parser. Held separately from the
// v17 cache to keep the two protocol families isolated during version
// switches; mesh tick picks v16 vs v17 by which cache holds the entry.
interface ParsedV16Entry {
  protocol: number
  chunkData: Uint8Array
  bitMap: number
  biomes: Int32Array
}
const parsedV16Cache = new Map<string, ParsedV16Entry>()

const pendingChunks = new PendingChunkBuffer()
const pendingNeighborHeal = new PendingNeighborHealTracker()
/** checksum of the last geometry sent per section, to answer `unchanged` instead of resending the same mesh (see sentGeometry.ts) */
const sentGeometry = new SentGeometryTracker()
let blindMeshWarnCount = 0
const BLIND_MESH_WARN_LIMIT = 5

const packetCaches = (): PacketCaches => ({
  raw: rawMapChunkCache,
  v17: parsedV17Cache,
  v16: parsedV16Cache
})

function notifyColumnsAwaitingNeighbor(neighborX: number, neighborZ: number) {
  for (const col of pendingNeighborHeal.takeColumnsAwaitingNeighbor(neighborX, neighborZ)) {
    postMessage({ type: 'neighborDataArrived', x: col.x, z: col.z, workerIndex })
  }
}

function onColumnDataArrived(x: number, z: number) {
  notifyColumnsAwaitingNeighbor(x, z)
}

function warnGenuinelyBlindMesh(columnX: number, columnZ: number, missingSides: number) {
  if (missingSides <= 0) return
  blindMeshWarnCount++
  if (blindMeshWarnCount <= BLIND_MESH_WARN_LIMIT) {
    console.warn(`[mesher] column ${columnX},${columnZ} meshed with ${missingSides}/4 side neighbors missing from both pipelines — genuinely blind mesh`)
  } else if (blindMeshWarnCount === BLIND_MESH_WARN_LIMIT + 1) {
    console.warn(`[mesher] genuinely blind mesh warnings suppressed after ${BLIND_MESH_WARN_LIMIT} occurrences`)
  }
}

function processChunkMessage(data: { x: number; z: number; chunk: any; customBlockModels?: any }) {
  world.addColumn(data.x, data.z, data.chunk)
  // --- Light sync (folded in from main): apply any light that arrived before
  //     this column's data. Doing it here (not inline in the handler) means
  //     chunks replayed from pendingChunks via drainPendingChunks() also get
  //     their buffered light applied.
  syncV17LightToColumn(data.x, data.z)
  const lightKey = rawCacheKey(data.x, data.z)
  if (pendingLightDirtyColumns.delete(lightKey) || updateLightV17Cache.has(lightKey)) {
    dirtyColumnSectionsForLightUpdate(data.x, data.z)
  }
  if (data.customBlockModels) {
    const chunkKey = `${data.x},${data.z}`
    world.customBlockModels.set(chunkKey, data.customBlockModels)
  }
  const sectionH = SECTION_HEIGHT
  const minY = config?.worldMinY ?? 0
  const maxY = config?.worldMaxY ?? 256
  const column = world.getColumn(data.x, data.z)
  let hasAnySection = false
  for (let y = minY; y < maxY; y += sectionH) {
    if (column?.getSection?.(new Vec3(0, y, 0))) {
      hasAnySection = true
      break
    }
  }
  if (!hasAnySection) {
    const emptyHeightmap = new Int16Array(256).fill(EMPTY_COLUMN_HEIGHTMAP_SENTINEL)
    postMessage({ type: 'heightmap', key: `${data.x >> 4},${data.z >> 4}`, heightmap: emptyHeightmap }, [emptyHeightmap.buffer])
  }
}

function drainPendingChunks() {
  if (!world) return
  pendingChunks.drain(msg => {
    dropRawMapChunkOnLightOnlyReload(msg.isLightUpdate, rawMapChunkCache, rawCacheKey(msg.x, msg.z))
    processChunkMessage(msg)
    onColumnDataArrived(msg.x, msg.z)
  })
}

// 1.16 sky/block light cache — same shape as the v17 entry, populated by
// `processUpdateLightV16` (which calls the shared `parseUpdateLightV17`
// WASM export). Separate map for the same isolation reasons as
// `parsedV16Cache` above.
const updateLightV16Cache = new Map<string, UpdateLightColumnCache>()
const incomingUpdateLightV16Cache = new Map<string, UpdateLightColumnCache>()

// Mirrors `convertChunkToWasm`'s output (same layout: x + z*16 + y*256,
// y outer) so it can be dropped straight into `generate_geometry`.
const convertRawMapChunkToWasm = (raw: RawMapChunkEntry, version: string): ChunkConversionResult | null => {
  if (!wasm || !(wasm as any).parseMapChunkV18Plus) return null
  // 1.18 introduced the new chunk format; on earlier protocols the packet
  // shape differs and our parser would throw. Fall back to the JS path.
  if (raw.protocol < 757) return null
  const globalBits = getGlobalPaletteBits(version)
  let parsed: any
  try {
    parsed = (wasm as any).parseMapChunkV18Plus(raw.rawPacket, raw.numSections, globalBits.blocks, globalBits.biomes, raw.protocol)
  } catch (err) {
    console.warn('[WASM Mesher] parseMapChunkV18Plus failed, falling back:', err)
    return null
  }
  const meta = getBlockMeta(version)
  const blockStates: Uint16Array = parsed.blockStates
  let blockCount = 0
  for (let i = 0; i < blockStates.length; i++) {
    if (blockStates[i] !== 0) blockCount++
  }
  return {
    blockStates,
    blockLight: parsed.blockLight,
    skyLight: parsed.skyLight,
    biomesArray: parsed.biomes,
    invisibleBlocks: meta.invisibleBlocks,
    transparentBlocks: meta.transparentBlocks,
    noAoBlocks: meta.noAoBlocks,
    cullIdenticalBlocks: meta.cullIdenticalBlocks,
    occludingBlocks: meta.occludingBlocks,
    blockCount
  }
}

// 1.17 conversion: WASM now returns blockStates **and** per-block biomes
// (expanded from the 4×4×4 cell layout). Light comes from the paired
// `update_light` cache when available; otherwise we fall back to full
// daylight (sky=15) and no block light so geometry stays visible.
const convertParsedV17ToWasm = (entry: ParsedV17Entry, lightEntry: UpdateLightColumnCache | undefined, version: string): ChunkConversionResult | null => {
  if (!wasm || !(wasm as any).parseChunkSectionsV16V17) return null
  // Empty `Int32Array` signals "no biomes captured" — WASM falls back to
  // `default_biome` for every block. Plains (id 1) matches the JS path.
  const biomesCells = entry.biomes ?? new Int32Array(0)
  const DEFAULT_BIOME = 1
  let parsed: any
  try {
    parsed = (wasm as any).parseChunkSectionsV16V17(entry.chunkData, entry.bitMapLoHi, entry.numSections, entry.maxBitsPerBlock, biomesCells, DEFAULT_BIOME)
  } catch (err) {
    console.warn('[WASM Mesher] parseChunkSectionsV16V17 failed, falling back:', err)
    return null
  }
  const blockStates: Uint16Array = parsed.blockStates
  const totalBlocks = blockStates.length
  let blockLight: Uint8Array
  let skyLight: Uint8Array
  if (lightEntry) {
    skyLight = displayLightColumn(lightEntry, 'sky', config?.skyLight ?? 15)
    blockLight = displayLightColumn(lightEntry, 'block', 0)
  } else {
    blockLight = new Uint8Array(totalBlocks)
    skyLight = new Uint8Array(totalBlocks)
    skyLight.fill(config?.skyLight ?? 15)
  }
  const biomesArray: Uint8Array = parsed.biomes
  let blockCount = 0
  for (let i = 0; i < totalBlocks; i++) {
    if (blockStates[i] !== 0) blockCount++
  }
  const meta = getBlockMeta(version)
  return {
    blockStates,
    blockLight,
    skyLight,
    biomesArray,
    invisibleBlocks: meta.invisibleBlocks,
    transparentBlocks: meta.transparentBlocks,
    noAoBlocks: meta.noAoBlocks,
    cullIdenticalBlocks: meta.cullIdenticalBlocks,
    occludingBlocks: meta.occludingBlocks,
    blockCount
  }
}

// 1.16 conversion: shares the WASM parser with 1.17 (chunk-section wire
// format is identical between 1.16.x and 1.17). The fixed parameters
// (16 sections, max_bits_per_block=14) match the prismarine-chunk@1.16
// defaults — anything else means a non-vanilla server we don't support
// on the fast path, in which case we return null and fall back to the
// JS column-walk via `convertChunkToWasm`.
const convertParsedV16ToWasm = (entry: ParsedV16Entry, lightEntry: UpdateLightColumnCache | undefined, version: string): ChunkConversionResult | null => {
  if (!wasm || !(wasm as any).parseChunkSectionsV16V17) return null
  const NUM_SECTIONS = 16
  const MAX_BITS_PER_BLOCK = 15
  const DEFAULT_BIOME = 1
  // 1.16 bit mask is a varint that fits in i32 (only 16 sections used);
  // the WASM parser still expects [lo,hi] u32 pairs (one pair per long),
  // so widen the single number to [bitMap, 0].
  const bitMapLoHi = new Uint32Array([entry.bitMap >>> 0, 0])
  const biomesCells = entry.biomes ?? new Int32Array(0)
  let parsed: any
  try {
    parsed = (wasm as any).parseChunkSectionsV16V17(entry.chunkData, bitMapLoHi, NUM_SECTIONS, MAX_BITS_PER_BLOCK, biomesCells, DEFAULT_BIOME)
  } catch (err) {
    console.warn('[WASM Mesher] parseChunkSectionsV16V17 (v16) failed, falling back:', err)
    return null
  }
  const blockStates: Uint16Array = parsed.blockStates
  const totalBlocks = blockStates.length
  let blockLight: Uint8Array
  let skyLight: Uint8Array
  if (lightEntry) {
    skyLight = displayLightColumn(lightEntry, 'sky', config?.skyLight ?? 15)
    blockLight = displayLightColumn(lightEntry, 'block', 0)
  } else {
    blockLight = new Uint8Array(totalBlocks)
    skyLight = new Uint8Array(totalBlocks)
    skyLight.fill(config?.skyLight ?? 15)
  }
  const biomesArray: Uint8Array = parsed.biomes
  let blockCount = 0
  for (let i = 0; i < totalBlocks; i++) {
    if (blockStates[i] !== 0) blockCount++
  }
  const meta = getBlockMeta(version)
  return {
    blockStates,
    blockLight,
    skyLight,
    biomesArray,
    invisibleBlocks: meta.invisibleBlocks,
    transparentBlocks: meta.transparentBlocks,
    noAoBlocks: meta.noAoBlocks,
    cullIdenticalBlocks: meta.cullIdenticalBlocks,
    occludingBlocks: meta.occludingBlocks,
    blockCount
  }
}

// ---------------------------------------------------------------------------
// Fused parse+mesh helpers (single WASM call, no typed arrays in JS heap)
// ---------------------------------------------------------------------------

/// Fused single-column mesh for 1.18+ raw map_chunk.
/// Returns the GeometryOutput directly (or null on failure → fallback).
const meshColumnFromRawV18Plus = (
  raw: RawMapChunkEntry,
  x: number,
  z: number,
  worldMinY: number,
  worldMaxY: number,
  meta: ReturnType<typeof getBlockMeta>
): any | null => {
  if (!wasm || !(wasm as any).generateGeometryFromMapChunkV18Plus) return null
  if (raw.protocol < 757) return null
  const columnHeight = worldMaxY - worldMinY
  const globalBits = getGlobalPaletteBits(version)
  try {
    return (wasm as any).generateGeometryFromMapChunkV18Plus(
      raw.rawPacket,
      raw.numSections,
      globalBits.blocks,
      globalBits.biomes,
      raw.protocol,
      x,
      worldMinY,
      z,
      columnHeight,
      worldMinY,
      worldMaxY,
      worldMinY,
      meta.invisibleBlocks,
      meta.transparentBlocks,
      meta.noAoBlocks,
      meta.cullIdenticalBlocks,
      meta.occludingBlocks,
      config?.enableLighting !== false,
      config?.smoothLighting !== false,
      config?.skyLight ?? 15
    )
  } catch (err) {
    console.warn('[WASM Mesher] generateGeometryFromMapChunkV18Plus failed, falling back:', err)
    return null
  }
}

/// Fused single-column mesh for 1.16 / 1.17 pre-parsed chunk sections.
const meshColumnFromParsedV16V17 = (
  chunkData: Uint8Array,
  bitMapLoHi: Uint32Array,
  numSections: number,
  maxBitsPerBlock: number,
  biomesCells: Int32Array | undefined,
  defaultBiome: number,
  skyLight: Uint8Array | null,
  blockLight: Uint8Array | null,
  x: number,
  z: number,
  worldMinY: number,
  worldMaxY: number,
  meta: ReturnType<typeof getBlockMeta>
): any | null => {
  if (!wasm || !(wasm as any).generateGeometryFromParsedV16V17) return null
  const columnHeight = worldMaxY - worldMinY
  try {
    return (wasm as any).generateGeometryFromParsedV16V17(
      chunkData,
      bitMapLoHi,
      numSections,
      maxBitsPerBlock,
      biomesCells ?? new Int32Array(0),
      defaultBiome,
      skyLight ?? new Uint8Array(0),
      blockLight ?? new Uint8Array(0),
      x,
      worldMinY,
      z,
      columnHeight,
      worldMinY,
      worldMaxY,
      worldMinY,
      meta.invisibleBlocks,
      meta.transparentBlocks,
      meta.noAoBlocks,
      meta.cullIdenticalBlocks,
      meta.occludingBlocks,
      config?.enableLighting !== false,
      config?.smoothLighting !== false,
      config?.skyLight ?? 15
    )
  } catch (err) {
    console.warn('[WASM Mesher] generateGeometryFromParsedV16V17 failed, falling back:', err)
    return null
  }
}

// ---------------------------------------------------------------------------
// Fused multi-column helpers.
// Zero-alloc: reuse existing TypedArray buffers from caches, no concat.
// ---------------------------------------------------------------------------

const meshMultiColumnsFromRawV18Plus = (
  chunksToUse: Array<{ x: number; z: number; chunk: any }>,
  x: number,
  z: number,
  worldMinY: number,
  worldMaxY: number,
  meta: ReturnType<typeof getBlockMeta>
): any | null => {
  if (!wasm || !(wasm as any).generateGeometryFromMapChunkV18PlusMulti) return null
  const chunkCount = chunksToUse.length
  if (chunkCount === 0) return null

  const rawPackets: Uint8Array[] = []
  const numSectionsList = new Uint32Array(chunkCount)
  const chunkXs = new Int32Array(chunkCount)
  const chunkZs = new Int32Array(chunkCount)
  let protocol = 0

  for (let i = 0; i < chunkCount; i++) {
    const raw = rawMapChunkCache.get(rawCacheKey(chunksToUse[i].x, chunksToUse[i].z))
    if (!raw || raw.protocol < 757) return null
    rawPackets.push(raw.rawPacket)
    numSectionsList[i] = raw.numSections
    chunkXs[i] = chunksToUse[i].x
    chunkZs[i] = chunksToUse[i].z
    if (i === 0) protocol = raw.protocol
  }

  const columnHeight = worldMaxY - worldMinY
  const globalBits = getGlobalPaletteBits(version)
  try {
    return (wasm as any).generateGeometryFromMapChunkV18PlusMulti(
      rawPackets,
      numSectionsList,
      globalBits.blocks,
      globalBits.biomes,
      protocol,
      chunkXs,
      chunkZs,
      x,
      worldMinY,
      z,
      columnHeight,
      worldMinY,
      worldMaxY,
      worldMinY,
      meta.invisibleBlocks,
      meta.transparentBlocks,
      meta.noAoBlocks,
      meta.cullIdenticalBlocks,
      meta.occludingBlocks,
      config?.enableLighting !== false,
      config?.smoothLighting !== false,
      config?.skyLight ?? 15
    )
  } catch (err) {
    console.warn('[WASM Mesher] generateGeometryFromMapChunkV18PlusMulti failed:', err)
    return null
  }
}

const meshMultiColumnsFromParsedV16V17 = (
  chunksToUse: Array<{ x: number; z: number; chunk: any }>,
  x: number,
  z: number,
  worldMinY: number,
  worldMaxY: number,
  meta: ReturnType<typeof getBlockMeta>
): any | null => {
  if (!wasm || !(wasm as any).generateGeometryFromParsedV16V17Multi) return null
  const chunkCount = chunksToUse.length
  if (chunkCount === 0) return null

  // Determine which cache family owns all columns. Homogeneity is
  // guaranteed by the server protocol version: v16 and v17 caches are
  // never populated simultaneously within a session.
  let family: 'v17' | 'v16' | null = null
  for (let i = 0; i < chunkCount; i++) {
    const key = rawCacheKey(chunksToUse[i].x, chunksToUse[i].z)
    if (parsedV17Cache.has(key)) {
      if (family === 'v16') return null
      family = 'v17'
    } else if (parsedV16Cache.has(key)) {
      if (family === 'v17') return null
      family = 'v16'
    } else {
      return null
    }
  }
  if (!family) return null

  const chunkDataList: Uint8Array[] = []
  const biomesList: Int32Array[] = []
  const skyLightList: Uint8Array[] = []
  const blockLightList: Uint8Array[] = []
  const numSectionsList = new Uint32Array(chunkCount)
  const chunkXs = new Int32Array(chunkCount)
  const chunkZs = new Int32Array(chunkCount)
  const bitMapLoHi = new Uint32Array(chunkCount * 2)
  let maxBitsPerBlock = 15

  for (let i = 0; i < chunkCount; i++) {
    const key = rawCacheKey(chunksToUse[i].x, chunksToUse[i].z)
    if (family === 'v17') {
      const entry = parsedV17Cache.get(key)!
      chunkDataList.push(entry.chunkData)
      biomesList.push(entry.biomes ?? new Int32Array(0))
      numSectionsList[i] = entry.numSections
      bitMapLoHi[i * 2] = entry.bitMapLoHi[0]
      bitMapLoHi[i * 2 + 1] = entry.bitMapLoHi[1]
      if (i === 0) maxBitsPerBlock = entry.maxBitsPerBlock
      const light = resolveUpdateLightV17Entry(chunksToUse[i].x, chunksToUse[i].z, chunksToUse[i].chunk, worldMinY, worldMaxY)
      skyLightList.push(light?.skyLight ?? new Uint8Array(0))
      blockLightList.push(light?.blockLight ?? new Uint8Array(0))
    } else {
      const entry = parsedV16Cache.get(key)!
      chunkDataList.push(entry.chunkData)
      biomesList.push(entry.biomes ?? new Int32Array(0))
      numSectionsList[i] = 16
      const bm = entry.bitMap >>> 0
      bitMapLoHi[i * 2] = bm
      bitMapLoHi[i * 2 + 1] = 0
      const light = displayCachedLight(updateLightV16Cache.get(key))
      skyLightList.push(light?.skyLight ?? new Uint8Array(0))
      blockLightList.push(light?.blockLight ?? new Uint8Array(0))
    }
    chunkXs[i] = chunksToUse[i].x
    chunkZs[i] = chunksToUse[i].z
  }

  const columnHeight = worldMaxY - worldMinY
  try {
    return (wasm as any).generateGeometryFromParsedV16V17Multi(
      chunkDataList,
      bitMapLoHi,
      numSectionsList,
      maxBitsPerBlock,
      biomesList,
      1,
      skyLightList,
      blockLightList,
      chunkXs,
      chunkZs,
      x,
      worldMinY,
      z,
      columnHeight,
      worldMinY,
      worldMaxY,
      worldMinY,
      meta.invisibleBlocks,
      meta.transparentBlocks,
      meta.noAoBlocks,
      meta.cullIdenticalBlocks,
      meta.occludingBlocks,
      config?.enableLighting !== false,
      config?.smoothLighting !== false,
      config?.skyLight ?? 15
    )
  } catch (err) {
    console.warn('[WASM Mesher] generateGeometryFromParsedV16V17Multi failed:', err)
    return null
  }
}

const handleMessage = async (data: any) => {
  const globalVar: any = globalThis

  if (data.type === 'mcData') {
    globalVar.mcData = data.mcData
    globalVar.loadedData = data.mcData
  }

  if (data.config) {
    config = { ...config, ...data.config }
    version = config.version || version
    world ??= new World(version)
    world.config = { ...world.config, ...data.config }
    globalThis.world = world
    globalThis.Vec3 = Vec3
    setConversionCacheLimit(config.disableConversionCache ? 0 : CONVERSION_CACHE_LIMIT)
  }

  switch (data.type) {
    case 'viewerChunkPosition': {
      viewerChunk = { x: data.x, z: data.z }
      break
    }
    case 'clientLightProbe': {
      setClientLightProbePositions(data.points)
      break
    }
    case 'mesherData': {
      setMesherData(data.blockstatesModels, data.blocksAtlas, data.config.outputFormat === 'webgpu')
      ;(globalThis as any).__wasmBlockModelCache = new Map()
      // Conservative: blockstates/version/world config may have changed.
      clearConversionCache()

      await initWasm()
      allDataReady = true
      workerIndex = data.workerIndex
      drainPendingChunks()
      break
    }
    case 'dirty': {
      const loc = new Vec3(data.x, data.y, data.z)
      setSectionDirty(loc, data.value)
      {
        const sectionHeight = getSectionHeight()
        const key = sectionKey(Math.floor(loc.x / 16) * 16, Math.floor(loc.y / sectionHeight) * sectionHeight, Math.floor(loc.z / 16) * 16)
        if (data.urgent) {
          urgentSections.add(key)
          meshTickScheduler.kick()
        } else if (!data.value) urgentSections.delete(key)
        if (data.value) sentGeometry.noteRequest(key, data.installedGeometryId, data.forceGeometry)
        else sentGeometry.forget(key)
      }
      if (typeof data.lightPublicationVersion === 'number') {
        const sectionHeight = getSectionHeight()
        const key = sectionKey(Math.floor(loc.x / 16) * 16, Math.floor(loc.y / sectionHeight) * sectionHeight, Math.floor(loc.z / 16) * 16)
        dirtyLightMeta.set(key, {
          lightPublicationVersion: data.lightPublicationVersion,
          worldGeneration: data.worldGeneration
        })
      }
      {
        const sectionHeight = getSectionHeight()
        const key = sectionKey(Math.floor(loc.x / 16) * 16, Math.floor(loc.y / sectionHeight) * sectionHeight, Math.floor(loc.z / 16) * 16)
        if (
          typeof data.sessionEpoch === 'number' ||
          typeof data.columnIncarnation === 'number' ||
          typeof data.requestId === 'number' ||
          typeof data.topologyRevision === 'number'
        ) {
          dirtyVersionMeta.set(key, {
            sessionEpoch: data.sessionEpoch,
            columnIncarnation: data.columnIncarnation,
            requestId: data.requestId,
            topologyRevision: data.topologyRevision,
            neighborTopologyRevisions: data.neighborTopologyRevisions
          })
        }
        if (typeof data.clientLightRequestId === 'number' || typeof data.clientLightEditSeq === 'number') {
          dirtyTraceMeta.set(key, {
            clientLightRequestId: data.clientLightRequestId,
            clientLightEditSeq: data.clientLightEditSeq,
            clientLightSessionEpoch: data.clientLightSessionEpoch
          })
          if (isClientLightTraceEnabled() && isClientLightTraceArmed()) {
            postClientLightTrace(postTrace, {
              phase: 'mesherEnqueue',
              sectionKey: key,
              requestId: data.clientLightRequestId,
              editSeq: data.clientLightEditSeq,
              sessionEpoch: data.clientLightSessionEpoch,
              lightVersion: data.lightPublicationVersion,
              worldGeneration: data.worldGeneration,
              workerIndex
            })
          }
        }
      }
      break
    }
    case 'clientLightTraceConfig': {
      enableClientLightTrace(Boolean(data.enabled))
      armClientLightTrace(Boolean(data.armed))
      break
    }
    case 'chunk': {
      // Invalidate BEFORE replacing the column reference so a stale entry
      // can never outlive the old chunk object.
      invalidateConversion(data.x, data.z)
      dropRawMapChunkOnLightOnlyReload(data.isLightUpdate, rawMapChunkCache, rawCacheKey(data.x, data.z))
      if (!world) {
        pendingChunks.enqueue({
          x: data.x,
          z: data.z,
          chunk: data.chunk,
          customBlockModels: data.customBlockModels,
          isLightUpdate: data.isLightUpdate
        })
        break
      }
      processChunkMessage(data)
      onColumnDataArrived(data.x, data.z)
      break
    }
    case 'unloadChunk': {
      invalidateConversion(data.x, data.z)
      const unloadKey = rawCacheKey(data.x, data.z)
      rawMapChunkCache.delete(unloadKey)
      parsedV17Cache.delete(unloadKey)
      updateLightV17Cache.delete(unloadKey)
      incomingUpdateLightV17Cache.delete(unloadKey)
      parsedV16Cache.delete(unloadKey)
      updateLightV16Cache.delete(unloadKey)
      incomingUpdateLightV16Cache.delete(unloadKey)
      ownerOwnedLightColumns.delete(unloadKey)
      appliedOwnerLightVersion.delete(unloadKey)
      columnIncarnation.set(unloadKey, (columnIncarnation.get(unloadKey) ?? 1) + 1)
      pendingLightDirtyColumns.delete(unloadKey)
      if (!world) break
      world.removeColumn(data.x, data.z)
      world.customBlockModels.delete(`${data.x},${data.z}`)
      pendingNeighborHeal.clearColumn(data.x, data.z)
      sentGeometry.forgetColumn(data.x, data.z)
      requestTracker.clearColumn(data.x, data.z)
      clearTopologyPostCacheColumn(data.x, data.z)
      for (const key of [...dirtySections.keys()]) {
        const [sx, , sz] = key.split(',').map(Number)
        if (sx === data.x && sz === data.z) {
          dirtySections.delete(key)
          dirtyLightMeta.delete(key)
          dirtyTraceMeta.delete(key)
          dirtyVersionMeta.delete(key)
          urgentSections.delete(key)
        }
      }
      if (Object.keys(world.columns).length === 0) softCleanup()
      break
    }
    case 'blockUpdate': {
      const loc = new Vec3(data.pos.x, data.pos.y, data.pos.z).floored()
      if (data.stateId !== undefined && data.stateId !== null) {
        world?.setBlockStateId(loc, data.stateId)
      }

      const chunkX = Math.floor(loc.x / 16) * 16
      const chunkZ = Math.floor(loc.z / 16) * 16
      const liveColumn = world?.getColumn(chunkX, chunkZ)
      if (data.stateId == null || !patchConversionBlock(chunkX, chunkZ, liveColumn, loc.x, loc.y, loc.z, data.stateId)) {
        invalidateConversion(chunkX, chunkZ)
      }
      // Stage 3: the cached raw map_chunk no longer matches the live
      // column after a block update — drop it so the next mesh tick walks
      // the (now-updated) prismarine column instead.
      rawMapChunkCache.delete(rawCacheKey(chunkX, chunkZ))
      parsedV17Cache.delete(rawCacheKey(chunkX, chunkZ))
      parsedV16Cache.delete(rawCacheKey(chunkX, chunkZ))
      const chunkKey = `${chunkX},${chunkZ}`
      if (data.customBlockModels) {
        world?.customBlockModels.set(chunkKey, data.customBlockModels)
      }
      break
    }
    case 'setRawMapChunk': {
      // Stage 3 (issue-15-wasm): main thread captured the raw map_chunk
      // bytes mineflayer received and forwarded them here. We cache by
      // (x,z); the next mesh tick will prefer this raw entry over the JS
      // column-walk path. Invalidate the existing conversion cache entry
      // so the next mesh tick picks the new path even if the column
      // identity is unchanged.
      rawMapChunkCache.set(rawCacheKey(data.x, data.z), {
        rawPacket: data.rawPacket as Uint8Array,
        protocol: data.protocol as number,
        numSections: data.numSections as number
      })
      invalidateConversion(data.x, data.z)
      onColumnDataArrived(data.x, data.z)
      break
    }
    case 'setParsedMapChunkV17': {
      // 1.17 path: pre-extracted section bytes + bit mask from mineflayer.
      parsedV17Cache.set(rawCacheKey(data.x, data.z), {
        protocol: data.protocol as number,
        numSections: data.numSections as number,
        maxBitsPerBlock: data.maxBitsPerBlock as number,
        chunkData: data.chunkData as Uint8Array,
        bitMapLoHi: data.bitMapLoHi as Uint32Array,
        biomes: data.biomes as Int32Array | undefined
      })
      invalidateConversion(data.x, data.z)
      onColumnDataArrived(data.x, data.z)
      break
    }
    case 'setUpdateLightV17': {
      // 1.17 path: parse the raw `update_light` packet via WASM. The
      // (chunkX, chunkZ) come back inside the result — JS doesn't peek at
      // varints. May arrive before or after the matching map_chunk; either
      // way we cache and invalidate the column conversion so the next tick
      // merges real lighting in.
      // If WASM isn't ready yet, the packet is queued in
      // `pendingUpdateLightV17` and replayed by `initWasm`.
      processUpdateLightV17(data.rawPacket as Uint8Array, data.numSections as number)
      break
    }
    case 'setParsedMapChunkV16': {
      // 1.16 path: pre-extracted section bytes + (single-number) bit mask
      // from mineflayer. Stored separately from v17 to keep the two
      // protocol families isolated during version switches.
      parsedV16Cache.set(rawCacheKey(data.x, data.z), {
        protocol: data.protocol as number,
        chunkData: data.chunkData as Uint8Array,
        bitMap: data.bitMap as number,
        biomes: data.biomes as Int32Array
      })
      invalidateConversion(data.x, data.z)
      onColumnDataArrived(data.x, data.z)
      break
    }
    case 'setUpdateLightV16': {
      // 1.16 path: shares the wire format / WASM parser with 1.17 but
      // populates a separate `updateLightV16Cache`. Same pre-WASM queueing
      // semantics as v17.
      processUpdateLightV16(data.rawPacket as Uint8Array)
      break
    }
    case 'setOwnerAcceptFence': {
      if (typeof data.sessionEpoch === 'number') ownerSessionEpoch = data.sessionEpoch
      rejectOwnerPublications = data.rejectOwnerPublications === true
      break
    }
    case 'revertOwnerLightToIncoming': {
      if (typeof data.sessionEpoch === 'number') ownerSessionEpoch = data.sessionEpoch
      rejectOwnerPublications = true
      for (const key of [...ownerOwnedLightColumns]) {
        const [cx, cz] = key.split(',').map(Number)
        const v16In = incomingUpdateLightV16Cache.get(key)
        const v17In = incomingUpdateLightV17Cache.get(key)
        const v16 = updateLightV16Cache.get(key)
        const v17 = updateLightV17Cache.get(key)
        if (v16 && !v17) {
          const reverted = revertDisplayToIncoming({ incoming: v16In, display: v16 })
          if (reverted.display) updateLightV16Cache.set(key, reverted.display)
        } else {
          const reverted = revertDisplayToIncoming({ incoming: v17In, display: v17 })
          if (reverted.display) {
            updateLightV17Cache.set(key, reverted.display)
            // The legacy mesh path reads the JS column, so it must leave owner light too.
            syncV17LightToColumn(cx, cz)
          }
        }
        ownerOwnedLightColumns.delete(key)
        appliedOwnerLightVersion.delete(key)
      }
      break
    }
    case 'applyOwnerLightPublication': {
      if (rejectOwnerPublications) break
      if (typeof data.sessionEpoch === 'number' && ownerSessionEpoch !== 0 && data.sessionEpoch !== ownerSessionEpoch) break
      const checked = validateOwnerPublicationMessage(data)
      if (!checked.ok) break
      const sections = (data.sections ?? []) as Array<{ sx: number; sy: number; sz: number; blockLight: Uint8Array; skyLight?: Uint8Array }>
      const worldMinY = config?.worldMinY ?? 0
      const worldMaxY = config?.worldMaxY ?? 256
      const numSections = Math.max(1, Math.floor((worldMaxY - worldMinY) / 16))
      const columns = new Set<string>()
      for (const section of sections) columns.add(`${section.sx},${section.sz}`)
      const publicationVersion = typeof data.publicationVersion === 'number' ? data.publicationVersion : 0
      for (const col of columns) {
        const [cx, cz] = col.split(',').map(Number)
        const key = rawCacheKey(cx, cz)
        const v16 = updateLightV16Cache.get(key)
        const v17 = updateLightV17Cache.get(key)
        if (v16 && !v17) {
          const applied = applyOwnerPublicationToColumnCaches({
            incoming: incomingUpdateLightV16Cache.get(key),
            display: v16,
            sections,
            worldMinY,
            columnWorldX: cx,
            columnWorldZ: cz,
            numSections: v16.numSections
          })
          if (applied.incoming) incomingUpdateLightV16Cache.set(key, applied.incoming)
          updateLightV16Cache.set(key, applied.display)
        } else {
          const applied = applyOwnerPublicationToColumnCaches({
            incoming: incomingUpdateLightV17Cache.get(key),
            display: v17,
            sections,
            worldMinY,
            columnWorldX: cx,
            columnWorldZ: cz,
            numSections: v17?.numSections ?? numSections
          })
          if (applied.incoming) incomingUpdateLightV17Cache.set(key, applied.incoming)
          updateLightV17Cache.set(key, applied.display)
          // Light packets stop reaching this worker once the owner is ready, and the
          // legacy mesh path reads the JS column rather than the display cache.
          syncV17LightToColumn(cx, cz, ownerDeltaSectionWorldYs(sections, cx, cz))
        }
        ownerOwnedLightColumns.add(key)
        appliedOwnerLightVersion.set(key, publicationVersion)
        if (typeof data.sessionEpoch === 'number') ownerSessionEpoch = data.sessionEpoch
      }
      break
    }
    case 'reset': {
      world = undefined as any
      dirtySections.clear()
      dirtyLightMeta.clear()
      dirtyTraceMeta.clear()
      dirtyVersionMeta.clear()
      urgentSections.clear()
      appliedOwnerLightVersion.clear()
      columnIncarnation.clear()
      ownerSessionEpoch = 0
      rejectOwnerPublications = false
      requestTracker.clear()
      clearConversionCache()
      clearTopologyPostCache()
      rawMapChunkCache.clear()
      parsedV17Cache.clear()
      updateLightV17Cache.clear()
      incomingUpdateLightV17Cache.clear()
      ownerOwnedLightColumns.clear()
      pendingLightDirtyColumns.clear()
      parsedV16Cache.clear()
      updateLightV16Cache.clear()
      incomingUpdateLightV16Cache.clear()
      pendingChunks.clear()
      pendingNeighborHeal.clear()
      sentGeometry.clear()
      blindMeshWarnCount = 0
      globalVar.mcData = null
      globalVar.loadedData = null
      allDataReady = false
      break
    }
    case 'mc-web-ping': {
      const replyWorkerIndex = typeof data.workerIndex === 'number' ? data.workerIndex : workerIndex
      global.postMessage({
        type: 'mc-web-pong',
        workerIndex: replyWorkerIndex,
        t: data.t,
        recvAt: typeof performance !== 'undefined' ? performance.now() : undefined
      })
      break
    }
    case 'mc-web-ping': {
      const replyWorkerIndex = typeof data.workerIndex === 'number' ? data.workerIndex : workerIndex
      global.postMessage({
        type: 'mc-web-pong',
        workerIndex: replyWorkerIndex,
        t: data.t,
        recvAt: typeof performance !== 'undefined' ? performance.now() : undefined
      })
      break
    }
    case 'mc-web-ping': {
      const replyWorkerIndex = typeof data.workerIndex === 'number' ? data.workerIndex : workerIndex
      global.postMessage({
        type: 'mc-web-pong',
        workerIndex: replyWorkerIndex,
        t: data.t,
        recvAt: typeof performance !== 'undefined' ? performance.now() : undefined
      })
      break
    }
    case 'getHeightmap': {
      // Fallback path. With WASM column mesher as the sole path, the main
      // thread should be receiving heightmaps as `'heightmap'` push messages
      // posted by `processColumnTick`. This handler stays as a safety net for
      // cases where the WASM heightmap could not be extracted (length mismatch
      // or missing field) — see the `extractColumnHeightmap` warn below.
      console.warn(`[WASM Mesher] explicit getHeightmap request for ${data.x},${data.z} — push from processColumnTick missed?`)
      if (!world) {
        const emptyHeightmap = new Int16Array(256).fill(EMPTY_COLUMN_HEIGHTMAP_SENTINEL)
        postMessage({ type: 'heightmap', key: `${Math.floor(data.x / 16)},${Math.floor(data.z / 16)}`, heightmap: emptyHeightmap })
        break
      }
      const { key, heightmap } = handleGetHeightmap(world, data.x, data.z)
      postMessage({ type: 'heightmap', key, heightmap }, [heightmap.buffer])

      break
    }
    case 'getCustomBlockModel': {
      // same answer as the JS mesher worker (debug: which model a server put on a position)
      const pos = new Vec3(data.pos.x, data.pos.y, data.pos.z)
      const chunkKey = `${Math.floor(pos.x / 16) * 16},${Math.floor(pos.z / 16) * 16}`
      const customBlockModel = world?.customBlockModels.get(chunkKey)?.[`${pos.x},${pos.y},${pos.z}`]
      postMessage({ type: 'customBlockModel', chunkKey: world ? chunkKey : '', customBlockModel })
      break
    }
  }
}

// eslint-disable-next-line no-restricted-globals -- TODO
self.onmessage = ({ data }) => {
  if (Array.isArray(data)) {
    // eslint-disable-next-line unicorn/no-array-for-each
    data.forEach(handleMessage)
    return
  }

  handleMessage(data)
}

// Section height is always 16 in column mode (the only WASM path).
const getSectionHeight = () => SECTION_HEIGHT

function collectChunksForColumn(x: number, z: number) {
  return collectChunksForColumnUnion(x, z, (nx, nz) => world.getColumn(nx, nz), packetCaches())
}

function makeEmptyColumnGeometry(sx: number, sy: number, sz: number, sectionHeight: number, hadErrors: boolean): MesherGeometryOutput {
  return {
    sectionYNumber: (sy - (config?.worldMinY || 0)) >> 4,
    chunkKey: worldColumnKey(sx, sz),
    sectionStartY: sy,
    sectionEndY: sy + sectionHeight,
    sectionStartX: sx,
    sectionEndX: sx + 16,
    sectionStartZ: sz,
    sectionEndZ: sz + 16,
    sx: sx + 8,
    sy: sy + 8,
    sz: sz + 8,
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    colors: new Float32Array(0),
    skyLights: new Float32Array(0),
    blockLights: new Float32Array(0),
    uvs: new Float32Array(0),
    indices: new Uint32Array(0),
    indicesCount: 0,
    using32Array: false,
    tiles: {},
    heads: {},
    signs: {},
    banners: {},
    hadErrors,
    blocksCount: 0,
    visibilitySet: VISIBILITY_SET_ALL_TRUE
  }
}

// Full-column meshing path — the sole WASM mesh path.
// It groups dirty section keys by chunk column, runs one WASM call per column
// over the full Y range, then splits the column output back into per-section
// geometries. Only requested section keys are emitted back to the main thread.
async function processColumnTick() {
  beginTickWasmParseCache()
  try {
    await processColumnTickInner()
  } finally {
    endTickWasmParseCache()
  }
}

function dirtyHasUrgent() {
  for (const key of dirtySections.keys()) {
    if (urgentSections.has(key)) return true
  }
  return false
}

function requeueColumnGroups(pending: Array<{ sections: Array<{ key: string; count: number }> }>, urgentKeys: Set<string>) {
  for (const group of pending) {
    for (const section of group.sections) {
      dirtySections.set(section.key, (dirtySections.get(section.key) ?? 0) + section.count)
      if (urgentKeys.has(section.key)) urgentSections.add(section.key)
    }
  }
}

function yieldToIncomingMessages() {
  return new Promise<void>(resolve => {
    setTimeout(resolve, 0)
  })
}

async function processColumnTickInner() {
  const worldMinY = config?.worldMinY ?? 0
  const worldMaxY = config?.worldMaxY ?? 256
  const columnHeight = worldMaxY - worldMinY
  const sectionHeight = SECTION_HEIGHT

  // Group dirty sections by chunk column (`${x},${z}` in world block
  // coords — the same units used by section keys). This guarantees a
  // single WASM call per column per tick even when multiple section keys
  // of the same column are dirty.
  const { selected: groups, remaining } = selectColumnGroupsForTick(dirtySections, urgentSections, undefined, viewerChunk)
  dirtySections.clear()
  for (const [key, count] of remaining) dirtySections.set(key, count)
  const selectedUrgent = new Set<string>()
  for (const group of groups) {
    for (const section of group.sections) {
      if (urgentSections.delete(section.key)) selectedUrgent.add(section.key)
    }
  }
  if (isClientLightTraceEnabled() && isClientLightTraceArmed()) {
    postClientLightTrace(postTrace, {
      phase: 'mesherStart',
      queueDepth: groups.length,
      workerIndex
    })
  }

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex]!
    const { x, z, sections } = group
    // Mesh only the Y range of the requested sections (the rest of the column data still feeds culling, AO and light at its edges):
    // a block change asks for one or two sections, and meshing + splitting the whole 384-block column cost 45-105 ms per change on a
    // Windows RTX 2060 PC (wasm 17-32 ms, post 26-70 ms). A column load asks for every section, so it still meshes the full column.
    let slabStart = worldMaxY
    let slabEnd = worldMinY
    for (const section of sections) {
      slabStart = Math.min(slabStart, section.y)
      slabEnd = Math.max(slabEnd, section.y + sectionHeight)
    }
    slabStart = Math.max(worldMinY, slabStart)
    slabEnd = Math.min(worldMaxY, slabEnd)
    const isSlab = slabEnd > slabStart && slabEnd - slabStart < columnHeight
    const meshY = isSlab ? slabStart : worldMinY
    const meshHeight = isSlab ? slabEnd - slabStart : columnHeight
    /** the two-step path meshed only the slab (the fused raw-packet paths always mesh the full column) */
    let meshedSlab = false
    const targetChunk = world.getColumn(x, z)

    let exportedMap: Map<string, { exported: import('../../three/worldGeometryExport').ExportedSection; blocksCount: number }> | null = null
    let processTime = 0
    let prePhase = 0
    let wasmPhase = 0
    let postPhase = 0
    let preTargetConvert = 0
    let preNeighborConvert = 0
    let preNeighborCount = 0
    let preTypedArrayBuild = 0
    let preOther = 0
    let preCacheHits = 0
    let preCacheMisses = 0
    let preWasmParseHits = 0
    let preWasmParseMisses = 0
    let hadError = false
    let columnMeshPath = 'none'
    let chunkCount = 0
    let worldColumns3x3 = 0
    let parsedCache3x3 = 0
    // Outer-scope timestamps so we can finalize `processTime` and
    // `postPhase` AFTER the per-section emit loop runs (the loop builds
    // typed arrays, walks block-entity metadata, and calls postMessage —
    // all of which are part of the worker's real cost and must be
    // attributed to the column).
    let columnStart = 0
    let postStart = 0
    let usedLightColumns = new Set<string>()

    if (targetChunk && wasm) {
      columnStart = performance.now()
      const start = columnStart
      const t0 = start
      try {
        const chunksToUse = collectChunksForColumn(x, z)
        usedLightColumns = new Set(chunksToUse.map(entry => rawCacheKey(entry.x, entry.z)))
        chunkCount = chunksToUse.length
        const caches = packetCaches()
        worldColumns3x3 = countWorldColumns3x3(x, z, (nx, nz) => world.getColumn(nx, nz))
        parsedCache3x3 = countParsedCache3x3(x, z, caches)

        let missingSideCount = 0
        for (const [dx, dz] of SIDE_NEIGHBOR_OFFSETS) {
          const nx = x + dx
          const nz = z + dz
          if (!columnDataAvailable(nx, nz, (cx, cz) => world.getColumn(cx, cz), caches)) {
            pendingNeighborHeal.recordMissingSide(x, z, nx, nz)
            missingSideCount++
          }
        }
        warnGenuinelyBlindMesh(x, z, missingSideCount)

        let wasmResult: any
        let t1 = 0
        let usedFusedPath = false
        columnMeshPath = 'none'

        const meta = getBlockMeta(version)

        // ------------------------------------------------------------------
        // Fused fast-path: for single-column meshing (no neighbours), parse
        // and mesh in ONE WASM call so no typed arrays leave Rust memory.
        // Falls back to the old two-step path on any failure.
        // ------------------------------------------------------------------
        if (chunkCount === 1) {
          const rawEntry = rawMapChunkCache.get(rawCacheKey(x, z))
          const v17Entry = parsedV17Cache.get(rawCacheKey(x, z))
          const v16Entry = parsedV16Cache.get(rawCacheKey(x, z))

          if (rawEntry) {
            wasmResult = meshColumnFromRawV18Plus(rawEntry, x, z, worldMinY, worldMaxY, meta)
            if (wasmResult) columnMeshPath = 'v18_fused'
          } else if (v17Entry) {
            const v17Light = resolveUpdateLightV17Entry(x, z, targetChunk, worldMinY, worldMaxY)
            wasmResult = meshColumnFromParsedV16V17(
              v17Entry.chunkData,
              v17Entry.bitMapLoHi,
              v17Entry.numSections,
              v17Entry.maxBitsPerBlock,
              v17Entry.biomes,
              1,
              v17Light?.skyLight ?? null,
              v17Light?.blockLight ?? null,
              x,
              z,
              worldMinY,
              worldMaxY,
              meta
            )
            if (wasmResult) columnMeshPath = 'v17_fused'
          } else if (v16Entry) {
            const v16Light = displayCachedLight(updateLightV16Cache.get(rawCacheKey(x, z)))
            const bitMapLoHi = new Uint32Array([v16Entry.bitMap >>> 0, 0])
            wasmResult = meshColumnFromParsedV16V17(
              v16Entry.chunkData,
              bitMapLoHi,
              16,
              15,
              v16Entry.biomes,
              1,
              v16Light?.skyLight ?? null,
              v16Light?.blockLight ?? null,
              x,
              z,
              worldMinY,
              worldMaxY,
              meta
            )
            if (wasmResult) columnMeshPath = 'v16_fused'
          }

          if (wasmResult) {
            usedFusedPath = true
            t1 = performance.now()
            wasmPhase = t1 - t0
            preTargetConvert = wasmPhase
          }
        }

        // ------------------------------------------------------------------
        // Fused multi-column fast-path: parse+mesh all columns in one WASM
        // call with zero JS typed-array allocation.
        // Falls back to the old two-step path when the cache is incomplete
        // or any helper returns null.
        // ------------------------------------------------------------------
        if (!wasmResult && chunkCount > 1) {
          wasmResult =
            meshMultiColumnsFromRawV18Plus(chunksToUse, x, z, worldMinY, worldMaxY, meta) ??
            meshMultiColumnsFromParsedV16V17(chunksToUse, x, z, worldMinY, worldMaxY, meta)
          if (wasmResult) {
            columnMeshPath = 'multi_fused'
            usedFusedPath = true
            t1 = performance.now()
            wasmPhase = t1 - t0
            preTargetConvert = wasmPhase
          }
        }

        if (!wasmResult) {
          // --- Old two-step path (multi-column or fused fallback) ---
          const conversions: ChunkConversionResult[] = []
          const meshChunks: typeof chunksToUse = []
          for (const { x: cx, z: cz, chunk } of chunksToUse) {
            const cs = performance.now()
            const rawEntry = rawMapChunkCache.get(rawCacheKey(cx, cz))
            const v17Entry = parsedV17Cache.get(rawCacheKey(cx, cz))
            const v17Light = updateLightV17Cache.get(rawCacheKey(cx, cz))
            const v16Entry = parsedV16Cache.get(rawCacheKey(cx, cz))
            const v16Light = updateLightV16Cache.get(rawCacheKey(cx, cz))

            let conv: ChunkConversionResult | null = null
            let hit = false

            // WASM fast paths — parse is already fast (2.19× over JS). Cache
            // for the rest of this tick so 9 dirty columns share neighbour
            // parses. Bypass getOrConvertColumn so the conversion cache only
            // holds JS-fallback results.  When a WASM helper returns null
            // (unsupported protocol, parser error, …) we MUST fall through
            // to the JS column walk — otherwise the column would render as
            // empty geometry.
            const tickKey = rawCacheKey(cx, cz)
            if (chunk) {
              const cached = getOrConvertColumn(
                cx,
                cz,
                chunk,
                version,
                worldMinY,
                worldMaxY,
                () =>
                  (rawEntry && convertRawMapChunkToWasm(rawEntry, version)) ||
                  (v17Entry && convertParsedV17ToWasm(v17Entry, undefined, version)) ||
                  (v16Entry && convertParsedV16ToWasm(v16Entry, undefined, version)) ||
                  convertChunkToWasm(chunk, version, cx, cz, worldMinY, worldMaxY),
                chunk
              )
              conv = cached.result
              hit = cached.hit
            } else if (rawEntry) {
              const cached = getOrConvertTickWasmParse(tickKey, () => convertRawMapChunkToWasm(rawEntry, version))
              conv = cached.result
              if (cached.hit) preWasmParseHits++
              else preWasmParseMisses++
            } else if (v17Entry) {
              const cached = getOrConvertTickWasmParse(tickKey, () => convertParsedV17ToWasm(v17Entry, v17Light, version))
              conv = cached.result
              if (cached.hit) preWasmParseHits++
              else preWasmParseMisses++
            } else if (v16Entry) {
              const cached = getOrConvertTickWasmParse(tickKey, () => convertParsedV16ToWasm(v16Entry, v16Light, version))
              conv = cached.result
              if (cached.hit) preWasmParseHits++
              else preWasmParseMisses++
            }

            if (!conv) {
              // JS-fallback (column walk) — still cached, since this is the
              // expensive path the conversion cache was built for.
              // Cache-only neighbors (pipeline B without world.columns) are
              // skipped — fused multi should have handled them already.
              if (!chunk) continue
              const cached = getOrConvertColumn(
                cx,
                cz,
                chunk,
                version,
                worldMinY,
                worldMaxY,
                () => convertChunkToWasm(chunk, version, cx, cz, worldMinY, worldMaxY),
                chunk
              )
              conv = cached.result
              hit = cached.hit
            }

            const ce = performance.now()
            if (hit) preCacheHits++
            else preCacheMisses++
            if (cx === x && cz === z) {
              preTargetConvert += ce - cs
            } else {
              preNeighborConvert += ce - cs
              preNeighborCount++
            }
            const display = v17Light ?? v16Light
            if (display) {
              overlayDisplayLight(display, 'block', conv.blockLight, 0)
              overlayDisplayLight(display, 'sky', conv.skyLight, config?.skyLight ?? 15)
            }
            conversions.push(conv)
            meshChunks.push({ x: cx, z: cz, chunk })
          }
          usedLightColumns = new Set(meshChunks.map(entry => rawCacheKey(entry.x, entry.z)))

          const twoStepChunkCount = conversions.length
          if (twoStepChunkCount === 0) {
            throw new Error(`[WASM Mesher] no convertible columns for ${x},${z}`)
          }

          const { invisibleBlocks, transparentBlocks, noAoBlocks, cullIdenticalBlocks, occludingBlocks } = conversions[0]

          if (twoStepChunkCount === 1 || !(wasm as any).generate_geometry_multi) {
            const { blockStates, blockLight, skyLight, biomesArray } = conversions[0]
            t1 = performance.now()
            wasmResult = wasm.generate_geometry(
              x,
              meshY,
              z,
              meshHeight,
              worldMinY,
              worldMaxY,
              worldMinY,
              blockStates,
              blockLight,
              skyLight,
              biomesArray,
              invisibleBlocks,
              transparentBlocks,
              noAoBlocks,
              cullIdenticalBlocks,
              occludingBlocks,
              config?.enableLighting !== false,
              config?.smoothLighting !== false,
              config?.skyLight ?? 15
            )
            meshedSlab = isSlab
            columnMeshPath = isSlab ? 'two_step_single_slab' : 'two_step_single'
          } else {
            const tBuildStart = performance.now()
            const perChunkLen = conversions[0].blockStates.length
            const xs = new Int32Array(twoStepChunkCount)
            const zs = new Int32Array(twoStepChunkCount)
            const blockStatesAll = new Uint16Array(perChunkLen * twoStepChunkCount)
            const blockLightAll = new Uint8Array(perChunkLen * twoStepChunkCount)
            const skyLightAll = new Uint8Array(perChunkLen * twoStepChunkCount)
            const biomesAll = new Uint8Array(perChunkLen * twoStepChunkCount)

            for (let i = 0; i < twoStepChunkCount; i++) {
              const c = conversions[i]
              xs[i] = meshChunks[i].x
              zs[i] = meshChunks[i].z
              blockStatesAll.set(c.blockStates, perChunkLen * i)
              blockLightAll.set(c.blockLight, perChunkLen * i)
              skyLightAll.set(c.skyLight, perChunkLen * i)
              biomesAll.set(c.biomesArray, perChunkLen * i)
            }
            preTypedArrayBuild = performance.now() - tBuildStart

            t1 = performance.now()
            wasmResult = (wasm as any).generate_geometry_multi(
              x,
              meshY,
              z,
              meshHeight,
              worldMinY,
              worldMaxY,
              worldMinY,
              xs,
              zs,
              blockStatesAll,
              blockLightAll,
              skyLightAll,
              biomesAll,
              invisibleBlocks,
              transparentBlocks,
              noAoBlocks,
              cullIdenticalBlocks,
              occludingBlocks,
              config?.enableLighting !== false,
              config?.smoothLighting !== false,
              config?.skyLight ?? 15
            )
            meshedSlab = isSlab
            columnMeshPath = isSlab ? 'two_step_multi_slab' : 'two_step_multi'
          }
        }

        const t2 = performance.now()
        postStart = t2

        // Split full-column output back into per-section ExportedSection
        // entries — only for the section keys the main thread actually
        // requested. Sections in the column that were NOT requested are
        // intentionally skipped (the request tracker would warn if we
        // emitted sectionFinished for them).
        const requestedSectionKeys = sections.map(s => ({ x: s.x, y: s.y, z: s.z }))
        exportedMap = splitColumnWasmOutputToSections(wasmResult, requestedSectionKeys, {
          version,
          world,
          sectionHeight,
          shaderCubes: config?.shaderCubeBlocks === true,
          shaderCubeCutout: config?.shaderCubeCutout === true
        })

        // Push heightmap from the WASM column output. With column meshing as
        // the only WASM path, the main thread does not request heightmaps
        // explicitly anymore — the worker is the source of truth and pushes
        // a `'heightmap'` message every column tick. Key shape matches the
        // legacy `handleGetHeightmap` contract: `${chunkX>>4},${chunkZ>>4}`.
        const heightmapKey = `${x >> 4},${z >> 4}`
        // a slab mesh only saw its own Y range: its heightmap is partial (block changes re-request the column heightmap on their own)
        const wasmHeightmap = meshedSlab ? null : extractColumnHeightmap(wasmResult)
        if (meshedSlab) {
          // nothing to push
        } else if (wasmHeightmap) {
          postMessage({ type: 'heightmap', key: heightmapKey, heightmap: wasmHeightmap }, [wasmHeightmap.buffer])
        } else {
          console.warn(`[WASM Mesher] heightmap extraction returned null for column ${x},${z}, falling back to JS computeHeightmap`)
          const fallback = handleGetHeightmap(world, x, z)
          postMessage({ type: 'heightmap', key: fallback.key, heightmap: fallback.heightmap }, [fallback.heightmap.buffer])
        }

        if (!usedFusedPath) {
          prePhase = t1 - t0
          wasmPhase = t2 - t1
        }
        preOther = Math.max(0, prePhase - (preTargetConvert + preNeighborConvert + preTypedArrayBuild))
        // NOTE: `postPhase` and `processTime` are finalized AFTER the
        // per-section emit loop below — see the `Finalize column phase
        // numbers` block.
      } catch (err) {
        console.error(`[WASM Mesher] Error processing column ${x},${z}:`, err)
        hadError = true
      }
    }

    // Emit geometry + sectionFinished for each requested section. Column-
    // level perf metrics are attributed to the first sectionFinished of
    // the first requested section (others get zeros) so totals don't
    // double-count.
    //
    // Coherent chunk appearance: column mode relies on the existing
    // `_renderByChunks` / `chunkFinished` contract on the main thread.
    // ChunkMeshManager batches sections per column and reveals them
    // atomically once `WorldRendererCommon` sees the last
    // `sectionFinished` for the column. No dedicated `columnFinished`
    // worker message is needed.
    // Pass 1: build geometry + postMessage for each requested section.
    // We collect finished keys here and emit `sectionFinished` only in
    // Pass 2 below, after `postPhase` / `processTime` have been
    // finalized — otherwise the totals attached to the first event
    // would miss the typed-array allocation, block-entity walk, and
    // postMessage cost of every section in this column.
    const finished: Array<{ key: string; count: number }> = []
    for (const s of sections) {
      const { key, x: sx, y: sy, z: sz, count } = s

      if (exportedMap && !hadError) {
        const entry = exportedMap.get(key)
        const exported = entry?.exported
        const sectionBlocksCount = entry?.blocksCount ?? 0
        // Block entity metadata still needs a per-section world walk
        // (signs/heads/banners), matching the legacy per-section path.
        const topologyRevision = dirtyVersionMeta.get(key)?.topologyRevision
        const post = getOrComputeTopologyPost(key, topologyRevision, () => {
          const signs: Record<string, SignMeta> = {}
          const heads: Record<string, HeadMeta> = {}
          const banners: Record<string, BannerMeta> = {}
          const beTarget = { signs, heads, banners }
          const beOpts = { disableBlockEntityTextures: world.config.disableBlockEntityTextures }
          const { occludingLookup } = getBlockMeta(version)
          const visGraph = new VisGraph()
          const cursor = new Vec3(0, 0, 0)
          for (cursor.y = sy; cursor.y < sy + sectionHeight; cursor.y++) {
            for (cursor.z = sz; cursor.z < sz + 16; cursor.z++) {
              for (cursor.x = sx; cursor.x < sx + 16; cursor.x++) {
                const b = world.getBlock(cursor)
                if (!b) continue
                if (occludingLookup[b.stateId]) {
                  visGraph.setOpaque(cursor.x - sx, cursor.y - sy, cursor.z - sz)
                }
                collectBlockEntityMetadata(b, cursor.x, cursor.y, cursor.z, beTarget, beOpts, world)
              }
            }
          }
          return {
            visibilitySet: packVisibilitySet(visGraph.resolve()),
            signs,
            heads,
            banners
          }
        })
        const signs = post.payload.signs as Record<string, SignMeta>
        const heads = post.payload.heads as Record<string, HeadMeta>
        const banners = post.payload.banners as Record<string, BannerMeta>
        const sectionVisibilitySet = post.payload.visibilitySet as ReturnType<typeof packVisibilitySet>

        let geometry: MesherGeometryOutput
        let transferable: any[] = []
        const hasOpaqueMesh = (exported?.geometry.indices.length ?? 0) > 0
        const hasBlendMesh = (exported?.blendGeometry?.indices.length ?? 0) > 0
        const hasLegacyMesh = hasOpaqueMesh || hasBlendMesh
        const hasShaderCubes = (exported?.shaderCubes?.count ?? 0) > 0
        if (exported && (hasLegacyMesh || hasShaderCubes)) {
          const indices = createGeometryIndexArray(exported.geometry.indices)
          const using32Array = indices instanceof Uint32Array
          geometry = {
            sectionYNumber: (sy - (config?.worldMinY || 0)) >> 4,
            chunkKey: worldColumnKey(sx, sz),
            sectionStartY: sy,
            sectionEndY: sy + sectionHeight,
            sectionStartX: sx,
            sectionEndX: sx + 16,
            sectionStartZ: sz,
            sectionEndZ: sz + 16,
            sx: sx + 8,
            sy: sy + 8,
            sz: sz + 8,
            positions: new Float32Array(exported.geometry.positions),
            normals: new Float32Array(exported.geometry.normals),
            colors: new Float32Array(exported.geometry.colors),
            skyLights: new Float32Array(exported.geometry.skyLights),
            blockLights: new Float32Array(exported.geometry.blockLights),
            uvs: new Float32Array(exported.geometry.uvs),
            indices,
            indicesCount: exported.geometry.indices.length,
            using32Array,
            tiles: {},
            heads,
            signs,
            banners,
            hadErrors: false,
            // Per-section block bucket size from the column split. The
            // field is informational (used by `chunkMeshManager` for the
            // `B:` debug overlay stat) and matches the per-section path's
            // semantics: number of blocks that contributed faces to this
            // section's geometry.
            blocksCount: sectionBlocksCount,
            visibilitySet: sectionVisibilitySet
          }
          if (exported.shaderCubes) {
            geometry.shaderCubes = {
              words: new Uint32Array(exported.shaderCubes.words),
              count: exported.shaderCubes.count,
              formatVersion: SHADER_CUBES_FORMAT_VERSION
            }
          }
          if (exported.blendGeometry && hasBlendMesh) {
            geometry.blend = {
              positions: new Float32Array(exported.blendGeometry.positions),
              normals: new Float32Array(exported.blendGeometry.normals),
              colors: new Float32Array(exported.blendGeometry.colors),
              skyLights: new Float32Array(exported.blendGeometry.skyLights),
              blockLights: new Float32Array(exported.blendGeometry.blockLights),
              uvs: new Float32Array(exported.blendGeometry.uvs),
              indices: createGeometryIndexArray(exported.blendGeometry.indices)
            }
          }
          transferable = [
            geometry.positions?.buffer,
            geometry.normals?.buffer,
            geometry.colors?.buffer,
            geometry.skyLights?.buffer,
            geometry.blockLights?.buffer,
            geometry.uvs?.buffer,
            //@ts-ignore
            geometry.indices?.buffer,
            geometry.blend?.positions?.buffer,
            geometry.blend?.normals?.buffer,
            geometry.blend?.colors?.buffer,
            geometry.blend?.skyLights?.buffer,
            geometry.blend?.blockLights?.buffer,
            geometry.blend?.uvs?.buffer,
            //@ts-ignore
            geometry.blend?.indices?.buffer,
            geometry.shaderCubes?.words?.buffer
          ].filter(Boolean)
        } else {
          geometry = makeEmptyColumnGeometry(sx, sy, sz, sectionHeight, false)
          geometry.visibilitySet = sectionVisibilitySet
          // Still attach block entity metadata so the main thread sees
          // signs/heads/banners even for empty-mesh sections.
          geometry.signs = signs
          geometry.heads = heads
          geometry.banners = banners
        }
        const versionMeta = takeGeometryVersionMeta(key, sx, sz, usedLightColumns)
        const urgentFlag = selectedUrgent.has(key) ? { urgent: true as const } : {}
        const decision = sentGeometry.enabled
          ? sentGeometry.decide(
              key,
              fingerprintGeometry({
                ...geometry,
                meta: { signs, heads, banners, visibilitySet: sectionVisibilitySet, blocksCount: geometry.blocksCount, indicesCount: geometry.indicesCount }
              })
            )
          : null
        // bytes of the arrays (debug stat: what an unchanged reply saves)
        const bytes = transferable.reduce((sum: number, buffer: ArrayBuffer) => sum + buffer.byteLength, 0)
        if (decision?.unchanged) {
          // the renderer shows exactly this mesh already: versions only, no arrays to transfer or rebuild
          postMessage({ type: 'geometry', key, unchanged: true, sameAs: decision.sameAs, bytes, workerIndex, ...versionMeta, ...urgentFlag })
        } else {
          // urgent (block change): the main thread handles it ahead of queued chunk-load results
          postMessage({ type: 'geometry', key, geometry, geometryId: decision?.geometryId, bytes, workerIndex, ...versionMeta, ...urgentFlag }, transferable)
        }
      } else if (hadError) {
        const errorGeometry = makeEmptyColumnGeometry(sx, sy, sz, sectionHeight, true)
        sentGeometry.forget(key)
        const versionMeta = takeGeometryVersionMeta(key, sx, sz, usedLightColumns)
        postMessage({ type: 'geometry', key, geometry: errorGeometry, workerIndex, ...versionMeta, ...(selectedUrgent.has(key) ? { urgent: true } : {}) })
      }
      // No targetChunk and no error: skip geometry message (mirrors
      // legacy behavior for sections whose chunk has been unloaded
      // mid-tick) but still emit sectionFinished below so the main
      // thread's sectionsWaiting counter unblocks.
      finished.push({ key, count })
    }

    // Finalize column phase numbers — now they include split + per-
    // section typed-array build + block-entity walk + geometry
    // postMessage cost.
    if (columnStart > 0 && !hadError) {
      const tEnd = performance.now()
      if (postStart > 0) postPhase = tEnd - postStart
      processTime = tEnd - columnStart
    }

    // Pass 2: emit sectionFinished events. Column-level perf metrics
    // are attributed to the first emitted sectionFinished (others get
    // zeros) so totals don't double-count.
    let attributed = false
    for (const { key, count } of finished) {
      for (let i = 0; i < count; i++) {
        emitSectionFinished({
          type: 'sectionFinished',
          key,
          workerIndex,
          ...(selectedUrgent.has(key) ? { urgent: true } : {}),
          processTime: !attributed ? processTime : 0,
          pre: !attributed ? prePhase : 0,
          wasm: !attributed ? wasmPhase : 0,
          post: !attributed ? postPhase : 0,
          preTargetConvert: !attributed ? preTargetConvert : 0,
          preNeighborConvert: !attributed ? preNeighborConvert : 0,
          preNeighborCount: !attributed ? preNeighborCount : 0,
          preTypedArrayBuild: !attributed ? preTypedArrayBuild : 0,
          preOther: !attributed ? preOther : 0,
          preCacheHits: !attributed ? preCacheHits : 0,
          preCacheMisses: !attributed ? preCacheMisses : 0,
          preWasmParseHits: !attributed ? preWasmParseHits : 0,
          preWasmParseMisses: !attributed ? preWasmParseMisses : 0,
          chunkCount: !attributed ? chunkCount : 0,
          worldColumns3x3: !attributed ? worldColumns3x3 : 0,
          parsedCache3x3: !attributed ? parsedCache3x3 : 0,
          columnMeshPath: !attributed ? columnMeshPath : 'none'
        })
        attributed = true
      }
    }
    if (groupIndex < groups.length - 1) {
      await yieldToIncomingMessages()
      if (dirtyHasUrgent()) {
        requeueColumnGroups(groups.slice(groupIndex + 1), selectedUrgent)
        break
      }
    }
  }
  if (isClientLightTraceEnabled() && isClientLightTraceArmed()) {
    postClientLightTrace(postTrace, {
      phase: 'mesherEnd',
      queueDepth: 0,
      workerIndex
    })
  }
}

const meshTickScheduler = createMeshTickScheduler(async () => {
  if (!allDataReady) return
  if (!wasmInitialized) {
    await initWasm()
    if (!wasmInitialized) return
  }
  if (dirtySections.size === 0) return
  try {
    await processColumnTick()
  } catch (err) {
    console.error('[WASM Mesher] processColumnTick failed:', err)
  }
})

setInterval(() => {
  meshTickScheduler.kick()
}, BULK_MESH_INTERVAL_MS)
