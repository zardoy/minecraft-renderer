/**
 * Shared WorldView types used by both main thread and mesher worker.
 */

import { Vec3 } from 'vec3'
import type { LandChunks } from '../world-mesher/messages'

/** Chunk position key format: "x,z" e.g. "16,16" */
export type ChunkPosKey = string

/** Chunk position object */
export type ChunkPos = { x: number; z: number }

/** World size parameters sent with chunk data */
export interface WorldSizeParams {
  minY: number
  worldHeight: number
}

/** Block update event data */
export interface BlockUpdateData {
  pos: Vec3
  stateId: number
}

/** Chunk load event data */
export interface LoadChunkData {
  x: number
  z: number
  /** The whole chunk with its light, see `packColumn`. */
  chunk: Uint32Array
  worldConfig: WorldSizeParams
}

/** Chunk unload event data */
export interface UnloadChunkData {
  x: number
  z: number
}

/** Biome update event data */
export interface BiomeUpdateData {
  biome: any
}

/** Answer to the request `land`. */
export interface GeneratedLandData {
  /** Number of chunks that were asked for. */
  requested: number
  /** Missing: there is no generator that could tell. The arrays move over to the renderer. */
  land?: LandChunks
}

/** What a renderer asks its world view for. One in a worker posts it to the page. */
export type WorldViewRequest =
  | { type: 'reloadLoadedChunks' }
  /** Answered with a `blockEntities` event. */
  | { type: 'blockEntities'; positions: string[] }
  /**
   * What chunks (cx, cz, cx, ...) look like from far away that were never loaded. Those that the server sent come as `farChunk`, now or
   * when they arrive. Every request gets a `generatedLand` event, with the others if a world generator can tell.
   */
  | { type: 'land'; chunks: Int32Array }

/**
 * WorldView events emitted to the renderer.
 */
export type WorldViewEvents = {
  chunkPosUpdate: (data: { pos: Vec3 }) => void
  blockUpdate: (data: BlockUpdateData) => void
  entity: (data: any) => void
  entityMoved: (data: any) => void
  playerEntity: (data: any) => void
  time: (data: number) => void
  /** 0 = full moon … 7 (vanilla order). Hosts should re-emit on day change (`bot.time.moonPhase`). */
  moonPhase: (phase: number) => void
  renderDistance: (viewDistance: number) => void
  /** Data (NBT) of signs, heads and banners by "x,y,z", `undefined` for none: asked for, or because it changed. */
  blockEntities: (data: Record<string, unknown>) => void
  markAsLoaded: (data: ChunkPos) => void
  unloadChunk: (data: UnloadChunkData) => void
  generatedLand: (data: GeneratedLandData) => void
  /** A chunk that the server sent although it is beyond the render distance, for the land there. */
  farChunk: (data: LoadChunkData) => void
  loadChunk: (data: LoadChunkData) => void
  onWorldSwitch: () => void
  end: () => void
  biomeUpdate: (data: BiomeUpdateData) => void
  biomeReset: () => void
}
