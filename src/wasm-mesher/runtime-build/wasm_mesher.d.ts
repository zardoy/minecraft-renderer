/* tslint:disable */
/* eslint-disable */

export class WasmLandBatch {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Block light in the low half, sky light in the high half.
   */
  takeLight(): Uint8Array;
  takeBiomes(): Uint16Array;
  /**
   * cx, cz, cx, ...
   */
  takeChunks(): Int32Array;
  takeStates(): Uint16Array;
  takeCrownLows(): Int16Array;
  takeCrownTops(): Int16Array;
  takeCrownLight(): Uint8Array;
  takeCrownStates(): Uint16Array;
  /**
   * World y above the highest block, -32768 where there is none.
   */
  takeTops(): Int16Array;
}

export class WasmMesher {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * The traits of every block state, see `getBlockTraits`.
   */
  constructor(traits: Uint8Array);
  /**
   * See `visible_faces`. `states` and `light` of a snapshot.
   */
  faces(states: Uint16Array, light: Uint8Array, lighting: boolean, smooth: boolean): Uint32Array;
}

export class WasmWorld {
  free(): void;
  [Symbol.dispose](): void;
  knowsLand(cx: number, cz: number): boolean;
  /**
   * The mesh of the section was lost, it gets a new job.
   */
  meshAgain(sx: number, sy: number, sz: number): void;
  /**
   * The same for a chunk beyond the render distance: only what it looks like from far away is kept.
   */
  seeColumn(cx: number, cz: number, words: Uint32Array): void;
  /**
   * Camera position in blocks and render distance in chunks.
   */
  setCamera(x: number, y: number, z: number, distance: number): void;
  /**
   * Sections without anything to draw since the last call: sx, sy, sz, revision, group, group size, sx, ...
   */
  takeEmpty(): Int32Array;
  /**
   * A column of any version, made by `packColumn`, see column_dump.rs.
   */
  loadColumn(cx: number, cz: number, words: Uint32Array, now: number): void;
  /**
   * The page wants the land of these chunks (cx, cz, cx, ...). Returns the ones that are not known.
   */
  requestLand(chunks: Int32Array): Int32Array;
  /**
   * The same order, block light in the low half, sky light in the high half. One entry when all are equal.
   */
  sectionLight(sx: number, sy: number, sz: number): Uint8Array | undefined;
  unloadColumn(cx: number, cz: number): void;
  /**
   * Other block models or mesher settings: all sections get a new job.
   */
  meshAllAgain(): void;
  /**
   * 4096 blocks, x + z * 16 + y * 256.
   */
  sectionStates(sx: number, sy: number, sz: number): Uint16Array | undefined;
  /**
   * Section y (blocks / 16) below which nothing is meshed.
   */
  setLowestSection(sy: number): void;
  /**
   * `emission`, `light_block`, `faces`: the light tables of the version (lightTablesRuntime.ts), empty when there are none: then
   * light only comes from the server. `traits`: of every block state, see `getBlockTraits`.
   * `use_server_light`: off means all light is calculated here.
   * `light_has_own_packets`: 1.14 to 1.17, a column without light waits for its light packet.
   */
  constructor(world_min_y: number, world_height: number, has_sky_light: boolean, use_server_light: boolean, light_has_own_packets: boolean, emission: Uint8Array, light_block: Uint8Array, faces: Uint32Array, traits: Uint8Array);
  /**
   * One piece of light work. 0: call again, more than 0: call again after this many milliseconds, -1: nothing left to do.
   */
  work(now: number): number;
  /**
   * Block light in the low half, sky light in the high half, -1 where it is not known.
   */
  light(x: number, y: number, z: number): number;
  /**
   * For F3: loaded columns, lit by the server, calculated, waited for the server's light in vain, changed blocks relit,
   * mesh jobs given out, sections without anything to draw, sections waiting for a job, chunks of known land.
   */
  stats(): Uint32Array;
  /**
   * The next section to mesh.
   */
  nextJob(now: number): WorldSnapshot | undefined;
  /**
   * 0 when the section is not loaded.
   */
  revision(sx: number, sy: number, sz: number): number;
  /**
   * On: keeps what every chunk looks like from far away, also after it was unloaded. Off: forgets it.
   */
  setLand(on: boolean): void;
  /**
   * Section coordinates (blocks / 16). Undefined when the section is not loaded.
   */
  snapshot(sx: number, sy: number, sz: number): WorldSnapshot | undefined;
  /**
   * World y of the highest visible block per block column, x + z * 16, -32768 where there is none.
   */
  heightmap(cx: number, cz: number): Int16Array | undefined;
  /**
   * The state that was there, -1 when the place is not loaded. `urgent`: the player is waiting for it.
   */
  setBlock(x: number, y: number, z: number, state: number, urgent: boolean): number;
  /**
   * Land of up to `limit` chunks that is new or was asked for, nearest first.
   */
  takeLand(limit: number): WasmLandBatch | undefined;
  readonly memoryBytes: number;
}

export class WorldSnapshot {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  readonly groupSize: number;
  /**
   * 18² entries or none, see `Snapshot::water_below`.
   */
  readonly waterBelow: Uint8Array;
  readonly missingColumns: number;
  /**
   * Section coordinates (blocks / 16).
   */
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  /**
   * Sections with the same group have to be shown in the same frame. 0: no group.
   */
  readonly group: number;
  /**
   * The same cells: block light in the low half, sky light in the high half.
   */
  readonly light: Uint8Array;
  /**
   * 1, 64 or 256 entries, see `Snapshot::biomes`.
   */
  readonly biomes: Uint16Array;
  /**
   * 18³ block states, x + z * 18 + y * 324, starting one block before the section.
   */
  readonly states: Uint16Array;
  readonly revision: number;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_wasmlandbatch_free: (a: number, b: number) => void;
  readonly __wbg_wasmmesher_free: (a: number, b: number) => void;
  readonly __wbg_wasmworld_free: (a: number, b: number) => void;
  readonly __wbg_worldsnapshot_free: (a: number, b: number) => void;
  readonly wasmlandbatch_takeBiomes: (a: number) => [number, number];
  readonly wasmlandbatch_takeChunks: (a: number) => [number, number];
  readonly wasmlandbatch_takeCrownLight: (a: number) => [number, number];
  readonly wasmlandbatch_takeCrownLows: (a: number) => [number, number];
  readonly wasmlandbatch_takeCrownStates: (a: number) => [number, number];
  readonly wasmlandbatch_takeCrownTops: (a: number) => [number, number];
  readonly wasmlandbatch_takeLight: (a: number) => [number, number];
  readonly wasmlandbatch_takeStates: (a: number) => [number, number];
  readonly wasmlandbatch_takeTops: (a: number) => [number, number];
  readonly wasmmesher_faces: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
  readonly wasmmesher_new: (a: number, b: number) => [number, number, number];
  readonly wasmworld_heightmap: (a: number, b: number, c: number) => [number, number];
  readonly wasmworld_knowsLand: (a: number, b: number, c: number) => number;
  readonly wasmworld_light: (a: number, b: number, c: number, d: number) => number;
  readonly wasmworld_loadColumn: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
  readonly wasmworld_memoryBytes: (a: number) => number;
  readonly wasmworld_meshAgain: (a: number, b: number, c: number, d: number) => void;
  readonly wasmworld_meshAllAgain: (a: number) => void;
  readonly wasmworld_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number];
  readonly wasmworld_nextJob: (a: number, b: number) => number;
  readonly wasmworld_requestLand: (a: number, b: number, c: number) => [number, number];
  readonly wasmworld_revision: (a: number, b: number, c: number, d: number) => number;
  readonly wasmworld_sectionLight: (a: number, b: number, c: number, d: number) => [number, number];
  readonly wasmworld_sectionStates: (a: number, b: number, c: number, d: number) => [number, number];
  readonly wasmworld_seeColumn: (a: number, b: number, c: number, d: number, e: number) => [number, number];
  readonly wasmworld_setBlock: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
  readonly wasmworld_setCamera: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmworld_setLand: (a: number, b: number) => void;
  readonly wasmworld_setLowestSection: (a: number, b: number) => void;
  readonly wasmworld_snapshot: (a: number, b: number, c: number, d: number) => number;
  readonly wasmworld_stats: (a: number) => [number, number];
  readonly wasmworld_takeEmpty: (a: number) => [number, number];
  readonly wasmworld_takeLand: (a: number, b: number) => number;
  readonly wasmworld_unloadColumn: (a: number, b: number, c: number) => void;
  readonly wasmworld_work: (a: number, b: number) => number;
  readonly worldsnapshot_biomes: (a: number) => [number, number];
  readonly worldsnapshot_group: (a: number) => number;
  readonly worldsnapshot_groupSize: (a: number) => number;
  readonly worldsnapshot_light: (a: number) => [number, number];
  readonly worldsnapshot_missingColumns: (a: number) => number;
  readonly worldsnapshot_revision: (a: number) => number;
  readonly worldsnapshot_states: (a: number) => [number, number];
  readonly worldsnapshot_sx: (a: number) => number;
  readonly worldsnapshot_sy: (a: number) => number;
  readonly worldsnapshot_sz: (a: number) => number;
  readonly worldsnapshot_waterBelow: (a: number) => [number, number];
  readonly __wbindgen_externrefs: WebAssembly.Table;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
