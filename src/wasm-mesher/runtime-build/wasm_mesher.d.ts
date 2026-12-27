/* tslint:disable */
/* eslint-disable */

export class JsLightEngine {
  free(): void;
  [Symbol.dispose](): void;
  pushEvent(event: any): void;
  getSkyLight(x: number, y: number, z: number): number;
  getBlockLight(x: number, y: number, z: number): number;
  setLightTables(emission: Uint8Array, opacity: Uint8Array): void;
  setOcclusionTable(occupancy: Uint8Array): void;
  setSkyLightEnabled(enabled: boolean): void;
  pollCompletedPublication(): any;
  step(budget_ms: number): boolean;
  constructor(world_min_y: number, world_height: number);
  readonly fallbackRelights: number;
}

export class WasmWorld {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * The mesh of the section was lost, it gets a new job.
   */
  meshAgain(sx: number, sy: number, sz: number): void;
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
   * 1.16 and 1.17: the raw `update_light` packet. The column does not have to be there yet.
   */
  lightPacketV17(packet: Uint8Array, now: number): void;
  /**
   * Section y (blocks / 16) below which nothing is meshed.
   */
  setLowestSection(sy: number): void;
  /**
   * 1.16 and 1.17: the section data of `map_chunk`. The light comes with `lightPacketV17`, before or after it.
   */
  loadSectionsV16V17(cx: number, cz: number, chunk_data: Uint8Array, bit_map: Uint32Array, block_bits: number, biomes: Int32Array | null | undefined, now: number): void;
  /**
   * 1.18+: the raw `map_chunk` packet, light included. Returns the chunk coordinates.
   */
  loadMapChunkV18Plus(packet: Uint8Array, protocol: number, block_bits: number, biome_bits: number, now: number): Int32Array;
  /**
   * `emission`, `light_block`, `faces`: the light tables of the version (lightTablesRuntime.ts), empty when there are none: then
   * light only comes from the server. `invisible_states`: block states that are never drawn, like air.
   * `use_server_light`: off means all light is calculated here.
   * `light_has_own_packets`: 1.14 to 1.17, a column without light waits for its light packet.
   */
  constructor(world_min_y: number, world_height: number, has_sky_light: boolean, use_server_light: boolean, light_has_own_packets: boolean, emission: Uint8Array, light_block: Uint8Array, faces: Uint32Array, invisible_states: Uint16Array);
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
   * mesh jobs given out, sections without anything to draw, sections waiting for a job.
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
  readonly memoryBytes: number;
}

export class WorldSnapshot {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  readonly groupSize: number;
  readonly missingColumns: number;
  readonly missingSkyLight: number;
  readonly missingBlockLight: number;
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

/**
 * Compute wireframe edge positions from a triangle mesh.
 *
 * Takes flat position and index arrays from an assembled mesh and returns a
 * flat array of line-segment positions (x1,y1,z1,x2,y2,z2, ...) representing
 * the unique edges of the mesh. Edge deduplication uses a `HashSet<(u32,u32)>`
 * keyed on (min_vertex_index, max_vertex_index).
 *
 * `positions` — flat `Float32Array` of vertex positions (3 floats per vertex).
 * `indices`  — flat `Uint32Array` of triangle indices (3 indices per triangle).
 *              For 16-bit index arrays, prefer [`compute_wireframe_edges_u16`]
 *              to avoid an extra JS-side `Uint32Array` allocation.
 */
export function computeWireframeEdges(positions: Float32Array, indices: Uint32Array): Float32Array;

/**
 * Same as [`compute_wireframe_edges`] but accepts a `Uint16Array` of indices.
 *
 * Avoids the JS-side `new Uint32Array(uint16)` allocation when the assembled
 * section uses 16-bit indices (typical for sections with < 65k vertices).
 */
export function computeWireframeEdgesU16(positions: Float32Array, indices: Uint16Array): Float32Array;

/**
 * VITALY's path: parse 1.18+ dump + light → run the mesher → return ONLY the final
 * geometry. Avoids marshalling the intermediate ~300KB block_states/biomes/lights
 * arrays back to JS.
 *
 * Combines `parseChunkDump118FullColumnAll` and `generate_geometry` into one Rust call.
 * All `generate_geometry` parameters (mesher config, block-state lists) are accepted
 * unchanged.
 */
export function generateGeometryFromDump118(section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, dump_buffer: Uint8Array, sky_light_concat: Uint8Array, block_light_concat: Uint8Array, sky_light_mask: Uint32Array, block_light_mask: Uint32Array, empty_sky_light_mask: Uint32Array, empty_block_light_mask: Uint32Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

/**
 * Fused parse+mesh for 1.18+ `map_chunk` wire format.
 *
 * Parses the raw packet inside Rust, meshes immediately, and returns ONLY the
 * final `GeometryOutput` — no intermediate typed arrays are materialised on the
 * JS heap.  This halves the number of JS<->WASM boundary crossings per column
 * and removes the largest per-column allocations (Uint16Array block_states +
 * three Uint8Arrays for biomes/light).
 *
 * `raw_packet` is the buffer captured from `bot._client.on('raw.map_chunk', ...)`;
 * it includes the leading packet-id varint (we skip it).
 */
export function generateGeometryFromMapChunkV18Plus(raw_packet: Uint8Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number, protocol: number, section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

/**
 * Fused multi-column parse+mesh for 1.18+ raw map_chunk.
 *
 * Parses multiple raw packets inside Rust and meshes them in a single
 * `mesher.generate_multi` call with correct per-neighbor AO/lighting.
 * No typed arrays are materialised on the JS heap.
 *
 * `raw_packets` — `Array<Uint8Array>`, one raw packet per column.
 * Reuses the existing JS-side per-column buffers (zero concat, zero alloc).
 *
 * `num_sections_list` — per-column section count (terrain height varies).
 *
 * Invariant: `chunk_xs[0]` / `chunk_zs[0]` is the **target** column whose
 * geometry is emitted. Neighbour columns provide border data to the mesher
 * but do not contribute directly to the output.
 */
export function generateGeometryFromMapChunkV18PlusMulti(raw_packets: Array<any>, num_sections_list: Uint32Array, max_bits_per_block: number, max_bits_per_biome: number, protocol: number, chunk_xs: Int32Array, chunk_zs: Int32Array, section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

/**
 * Fused parse+mesh for 1.16 / 1.17 chunk sections.
 *
 * Parses `chunk_data` (the raw section bytes from a `map_chunk` packet) inside
 * Rust and meshes immediately, returning only `GeometryOutput`.  Block states
 * and biomes never leave WASM memory.
 *
 * Light arrays (`sky_light` / `block_light`) come from a pre-parsed
 * `update_light` packet and are passed by reference (the JS-side update-light
 * cache already holds them as `Uint8Array`).  When light is absent the
 * function fills defaults (sky=15, block=0) internally.
 */
export function generateGeometryFromParsedV16V17(chunk_data: Uint8Array, bit_map_lo_hi: Uint32Array, num_sections: number, max_bits_per_block: number, biomes_cells: Int32Array, default_biome: number, sky_light: Uint8Array, block_light: Uint8Array, section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

/**
 * Fused multi-column parse+mesh for 1.16 / 1.17 chunk sections.
 *
 * Parses multiple columns inside Rust and meshes them in one
 * `mesher.generate_multi` call.  Block states and biomes never leave WASM
 * memory; light arrays are passed by reference from the JS-side
 * update-light caches.
 *
 * `chunk_data_list` — `Array<Uint8Array>`, one chunk_data buffer per column.
 * `bit_map_lo_hi` — flat `&[u32]` of length `chunkCount * 2`; each pair
 *                    (lo, hi) is the section mask for one column.
 * `num_sections_list` — per-column section count.
 * `biomes_cells_list` — `Array<Int32Array>`, may contain empty arrays for
 *                        columns without captured biomes.
 * `sky_light_list` / `block_light_list` — `Array<Uint8Array>`, may contain
 *   empty arrays for columns where update_light has not arrived yet.
 *
 * Invariant: `chunk_xs[0]` / `chunk_zs[0]` is the target column.
 */
export function generateGeometryFromParsedV16V17Multi(chunk_data_list: Array<any>, bit_map_lo_hi: Uint32Array, num_sections_list: Uint32Array, max_bits_per_block: number, biomes_cells_list: Array<any>, default_biome: number, sky_light_list: Array<any>, block_light_list: Array<any>, chunk_xs: Int32Array, chunk_zs: Int32Array, section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

/**
 * Main entry point for generating geometry
 *
 * Input: Serialized chunk data as TypedArrays
 * Output: Geometry data (positions, normals, colors, uvs, indices)
 */
export function generate_geometry(section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, block_states: Uint16Array, block_light: Uint8Array, sky_light: Uint8Array, biomes: Uint8Array, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

export function generate_geometry_multi(section_x: number, section_y: number, section_z: number, section_height: number, world_min_y: number, world_max_y: number, section_data_start_y: number, chunk_xs: Int32Array, chunk_zs: Int32Array, block_states: Uint16Array, block_light: Uint8Array, sky_light: Uint8Array, biomes: Uint8Array, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean, sky_light_value: number): any;

/**
 * Faces of a section from a snapshot, the same result type as `generate_geometry`.
 */
export function meshSnapshot(sx: number, sy: number, sz: number, states: Uint16Array, light: Uint8Array, invisible_blocks: Uint16Array, transparent_blocks: Uint16Array, no_ao_blocks: Uint16Array, cull_identical_blocks: Uint16Array, occluding_blocks: Uint16Array, enable_lighting: boolean, smooth_lighting: boolean): any;

/**
 * Parse a 1.18+ Minecraft chunk dump (column.dump() output).
 *
 * Returns an object: { blockStates: Uint16Array, biomes: Uint8Array, bytesRead: number }.
 * Throws on parse error.
 */
export function parseChunkDump118(buffer: Uint8Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number): any;

/**
 *   index = x + z*16 + y*256, where y goes 0..(num_sections*16).
 * Biomes are expanded from per-section 4×4×4 to per-block (matching prismarine-chunk's
 * `getBiome(pos)`).
 *
 * This is the drop-in replacement for `convertChunkToWasm`'s blocks+biomes extraction:
 * no JS hot loop, no per-section-to-full-column reorder. Light is still produced by
 * `unpackLightSection118` per section (caller is responsible).
 *
 * Returns: { blockStates: Uint16Array, biomes: Uint8Array, bytesRead: number }.
 */
export function parseChunkDump118FullColumn(buffer: Uint8Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number): any;

/**
 * Full drop-in replacement for `convertChunkToWasm`: parses dump + assembles light into
 * `convertChunkToWasm`-shaped Uint16Array(blocks) + Uint8Array(biomes/blockLight/skyLight).
 *
 * Light masks come as Uint32Array laid out as (low0, high0, low1, high1, ...).
 * The JS side flattens prismarine's [[high, low]] format into that order:
 *   `Uint32Array.of(...mask.flatMap(([h, l]) => [l >>> 0, h >>> 0]))`.
 *
 * `sky_light_concat` / `block_light_concat` = concatenation of present light section
 * buffers (each 2048 bytes), in mask-bit order (border-below first).
 *
 * Returns: { blockStates: Uint16Array, biomes: Uint8Array, blockLight: Uint8Array,
 *            skyLight: Uint8Array, bytesRead: number }.
 */
export function parseChunkDump118FullColumnAll(dump_buffer: Uint8Array, sky_light_concat: Uint8Array, block_light_concat: Uint8Array, sky_light_mask: Uint32Array, block_light_mask: Uint32Array, empty_sky_light_mask: Uint32Array, empty_block_light_mask: Uint32Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number): any;

/**
 * PoC bench helper: parse dump but return ONLY a checksum (no Uint16Array marshalling).
 * Lets us isolate raw parse cost from the JS<->WASM boundary cost.
 */
export function parseChunkDump118NoMarshal(buffer: Uint8Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number): number;

/**
 * Parse a 1.17 chunk-section payload (the bytes inside `chunkData` of a
 * `map_chunk` packet) into a flat `Uint16Array` of block states **and** an
 * expanded per-block biome `Uint8Array`.
 *
 * `chunk_data` — exactly the bytes between the `chunkData` length prefix and
 * the `blockEntities` count in the wire packet (i.e. what
 * `prismarine-chunk` 1.17 `ChunkColumn.load(data, bitMap)` consumes). The
 * JS-side caller (mineflayer/protodef) does the outer-packet parsing and
 * hands the slice in directly.
 *
 * `bit_map_lo_hi` — section mask flattened to `[low0, high0, low1, high1,
 * ...]` u32 pairs. Bit `s` indicates that section index `s` is present in
 * `chunk_data`. Sections without a set bit decode to all-zeros.
 *
 * `biomes_cells` — the 1.17 wire `biomes` field (varint[num_sections * 64]),
 * passed straight through as `Int32Array`. May be empty (`&[]`) when the
 * caller didn't capture biomes — every block then gets `default_biome`
 * (typically 1 = plains).
 *
 * Returns `{ blockStates: Uint16Array(num_sections * 4096),
 *            biomes: Uint8Array(num_sections * 4096),
 *            bytesRead, bytesTotal }`.
 * Layout of both arrays is `(s * 4096) | (y_in << 8) | (z << 4) | x`,
 * matching what the WASM mesher already consumes for 1.18+ blocks.
 *
 * Light is **not** produced here — in 1.17 it arrives in a separate
 * `update_light` packet (see `parseUpdateLightV17`). The JS bridge fills in
 * defaults (sky=15, block=0) or merges real data from a paired light cache.
 */
export function parseChunkSectionsV16V17(chunk_data: Uint8Array, bit_map_lo_hi: Uint32Array, num_sections: number, max_bits_per_block: number, biomes_cells: Int32Array, default_biome: number): any;

/**
 * Stage-3 entry: parse a raw `map_chunk` packet (1.18+) into the same shape as
 * `parseChunkDump118FullColumnAll` so the worker can drop it straight into
 * `generate_geometry`.
 *
 * `raw_packet` is the buffer captured from `bot._client.on('raw.map_chunk', ...)`;
 * it includes the leading packet-id varint (we skip it). `protocol` selects
 * the version-specific quirks (heightmaps NBT, trust_edges, anonymous NBT, etc.).
 *
 * Returns: `{ x, z, blockStates: Uint16Array, biomes: Uint8Array,
 *             blockLight: Uint8Array, skyLight: Uint8Array, bytesRead }`.
 */
export function parseMapChunkV18Plus(raw_packet: Uint8Array, num_sections: number, max_bits_per_block: number, max_bits_per_biome: number, protocol: number): any;

/**
 * Parse a raw 1.17 `update_light` packet (as captured by
 * `client.on('raw.update_light', ...)`) into flat per-block sky/block light
 * arrays the WASM mesher consumes.
 *
 * `raw_packet` includes the leading packet-id varint (we skip it).
 * `num_sections` should match the column the light is for (16 in 1.17).
 *
 * Returns `{ x, z, trustEdges, skyLight, blockLight, skyLightMask,
 *            emptySkyLightMask, blockLightMask, emptyBlockLightMask,
 *            skyBelow?, skyAbove?, blockBelow?, blockAbove?, bytesRead }`.
 * World arrays are `num_sections * 4096` (`x + z*16 + y_abs*256`).
 * Omitted sections are left 0 and are not authoritative — use the masks.
 */
export function parseUpdateLightV17(raw_packet: Uint8Array, num_sections: number): any;

/**
 * Unpack a single light section (2048 bytes, BitArrayNoSpan bpv=4) into 4096 nibble values.
 */
export function unpackLightSection118(buffer: Uint8Array): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_jslightengine_free: (a: number, b: number) => void;
  readonly __wbg_wasmworld_free: (a: number, b: number) => void;
  readonly __wbg_worldsnapshot_free: (a: number, b: number) => void;
  readonly computeWireframeEdges: (a: number, b: number, c: number, d: number) => [number, number];
  readonly computeWireframeEdgesU16: (a: number, b: number, c: number, d: number) => [number, number];
  readonly generateGeometryFromDump118: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number, c1: number, d1: number, e1: number, f1: number, g1: number, h1: number, i1: number, j1: number, k1: number) => any;
  readonly generateGeometryFromMapChunkV18Plus: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number) => any;
  readonly generateGeometryFromMapChunkV18PlusMulti: (a: any, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number, c1: number, d1: number) => any;
  readonly generateGeometryFromParsedV16V17: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number, c1: number, d1: number, e1: number, f1: number, g1: number) => any;
  readonly generateGeometryFromParsedV16V17Multi: (a: any, b: number, c: number, d: number, e: number, f: number, g: any, h: number, i: any, j: any, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number, c1: number, d1: number, e1: number, f1: number, g1: number, h1: number) => any;
  readonly generate_geometry: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number) => any;
  readonly generate_geometry_multi: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number, u: number, v: number, w: number, x: number, y: number, z: number, a1: number, b1: number, c1: number, d1: number, e1: number, f1: number) => any;
  readonly jslightengine_fallbackRelights: (a: number) => number;
  readonly jslightengine_getBlockLight: (a: number, b: number, c: number, d: number) => number;
  readonly jslightengine_getSkyLight: (a: number, b: number, c: number, d: number) => number;
  readonly jslightengine_js_new: (a: number, b: number) => number;
  readonly jslightengine_pollCompletedPublication: (a: number) => any;
  readonly jslightengine_pushEvent: (a: number, b: any) => void;
  readonly jslightengine_setLightTables: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly jslightengine_setOcclusionTable: (a: number, b: number, c: number) => void;
  readonly jslightengine_setSkyLightEnabled: (a: number, b: number) => void;
  readonly jslightengine_step: (a: number, b: number) => number;
  readonly meshSnapshot: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number) => [number, number, number];
  readonly parseChunkDump118: (a: number, b: number, c: number, d: number, e: number) => any;
  readonly parseChunkDump118FullColumn: (a: number, b: number, c: number, d: number, e: number) => any;
  readonly parseChunkDump118FullColumnAll: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number) => any;
  readonly parseChunkDump118NoMarshal: (a: number, b: number, c: number, d: number, e: number) => number;
  readonly parseChunkSectionsV16V17: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => any;
  readonly parseMapChunkV18Plus: (a: number, b: number, c: number, d: number, e: number, f: number) => any;
  readonly parseUpdateLightV17: (a: number, b: number, c: number) => any;
  readonly unpackLightSection118: (a: number, b: number) => [number, number];
  readonly wasmworld_heightmap: (a: number, b: number, c: number) => [number, number];
  readonly wasmworld_light: (a: number, b: number, c: number, d: number) => number;
  readonly wasmworld_lightPacketV17: (a: number, b: number, c: number, d: number) => [number, number];
  readonly wasmworld_loadColumn: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
  readonly wasmworld_loadMapChunkV18Plus: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number, number];
  readonly wasmworld_loadSectionsV16V17: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => [number, number];
  readonly wasmworld_memoryBytes: (a: number) => number;
  readonly wasmworld_meshAgain: (a: number, b: number, c: number, d: number) => void;
  readonly wasmworld_meshAllAgain: (a: number) => void;
  readonly wasmworld_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number) => [number, number, number];
  readonly wasmworld_nextJob: (a: number, b: number) => number;
  readonly wasmworld_revision: (a: number, b: number, c: number, d: number) => number;
  readonly wasmworld_sectionLight: (a: number, b: number, c: number, d: number) => [number, number];
  readonly wasmworld_sectionStates: (a: number, b: number, c: number, d: number) => [number, number];
  readonly wasmworld_setBlock: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
  readonly wasmworld_setCamera: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmworld_setLowestSection: (a: number, b: number) => void;
  readonly wasmworld_snapshot: (a: number, b: number, c: number, d: number) => number;
  readonly wasmworld_stats: (a: number) => [number, number];
  readonly wasmworld_takeEmpty: (a: number) => [number, number];
  readonly wasmworld_unloadColumn: (a: number, b: number, c: number) => void;
  readonly wasmworld_work: (a: number, b: number) => number;
  readonly worldsnapshot_biomes: (a: number) => [number, number];
  readonly worldsnapshot_group: (a: number) => number;
  readonly worldsnapshot_groupSize: (a: number) => number;
  readonly worldsnapshot_light: (a: number) => [number, number];
  readonly worldsnapshot_missingBlockLight: (a: number) => number;
  readonly worldsnapshot_missingColumns: (a: number) => number;
  readonly worldsnapshot_missingSkyLight: (a: number) => number;
  readonly worldsnapshot_revision: (a: number) => number;
  readonly worldsnapshot_states: (a: number) => [number, number];
  readonly worldsnapshot_sx: (a: number) => number;
  readonly worldsnapshot_sy: (a: number) => number;
  readonly worldsnapshot_sz: (a: number) => number;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_exn_store: (a: number) => void;
  readonly __externref_table_alloc: () => number;
  readonly __wbindgen_externrefs: WebAssembly.Table;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __externref_table_dealloc: (a: number) => void;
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
