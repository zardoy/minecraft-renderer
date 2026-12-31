let wasm;

function getArrayI16FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getInt16ArrayMemory0().subarray(ptr / 2, ptr / 2 + len);
}

function getArrayI32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getInt32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU16FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint16ArrayMemory0().subarray(ptr / 2, ptr / 2 + len);
}

function getArrayU32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedInt16ArrayMemory0 = null;
function getInt16ArrayMemory0() {
    if (cachedInt16ArrayMemory0 === null || cachedInt16ArrayMemory0.byteLength === 0) {
        cachedInt16ArrayMemory0 = new Int16Array(wasm.memory.buffer);
    }
    return cachedInt16ArrayMemory0;
}

let cachedInt32ArrayMemory0 = null;
function getInt32ArrayMemory0() {
    if (cachedInt32ArrayMemory0 === null || cachedInt32ArrayMemory0.byteLength === 0) {
        cachedInt32ArrayMemory0 = new Int32Array(wasm.memory.buffer);
    }
    return cachedInt32ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return decodeText(ptr, len);
}

let cachedUint16ArrayMemory0 = null;
function getUint16ArrayMemory0() {
    if (cachedUint16ArrayMemory0 === null || cachedUint16ArrayMemory0.byteLength === 0) {
        cachedUint16ArrayMemory0 = new Uint16Array(wasm.memory.buffer);
    }
    return cachedUint16ArrayMemory0;
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function passArray16ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 2, 2) >>> 0;
    getUint16ArrayMemory0().set(arg, ptr / 2);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

let WASM_VECTOR_LEN = 0;

const WasmLandBatchFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmlandbatch_free(ptr >>> 0, 1));

const WasmMesherFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmmesher_free(ptr >>> 0, 1));

const WasmWorldFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmworld_free(ptr >>> 0, 1));

const WorldSnapshotFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_worldsnapshot_free(ptr >>> 0, 1));

/**
 * What some chunks look like from far away, 256 entries for each of them, x + z * 16. See `ChunkLand`.
 */
export class WasmLandBatch {
    static __wrap(ptr) {
        ptr = ptr >>> 0;
        const obj = Object.create(WasmLandBatch.prototype);
        obj.__wbg_ptr = ptr;
        WasmLandBatchFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmLandBatchFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmlandbatch_free(ptr, 0);
    }
    /**
     * Block light in the low half, sky light in the high half.
     * @returns {Uint8Array}
     */
    takeLight() {
        const ret = wasm.wasmlandbatch_takeLight(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint16Array}
     */
    takeBiomes() {
        const ret = wasm.wasmlandbatch_takeBiomes(this.__wbg_ptr);
        var v1 = getArrayU16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * cx, cz, cx, ...
     * @returns {Int32Array}
     */
    takeChunks() {
        const ret = wasm.wasmlandbatch_takeChunks(this.__wbg_ptr);
        var v1 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {Uint16Array}
     */
    takeStates() {
        const ret = wasm.wasmlandbatch_takeStates(this.__wbg_ptr);
        var v1 = getArrayU16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * @returns {Int16Array}
     */
    takeCrownLows() {
        const ret = wasm.wasmlandbatch_takeCrownLows(this.__wbg_ptr);
        var v1 = getArrayI16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * @returns {Int16Array}
     */
    takeCrownTops() {
        const ret = wasm.wasmlandbatch_takeCrownTops(this.__wbg_ptr);
        var v1 = getArrayI16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * @returns {Uint8Array}
     */
    takeCrownLight() {
        const ret = wasm.wasmlandbatch_takeCrownLight(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Uint16Array}
     */
    takeCrownStates() {
        const ret = wasm.wasmlandbatch_takeCrownStates(this.__wbg_ptr);
        var v1 = getArrayU16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * World y above the highest block, -32768 where there is none.
     * @returns {Int16Array}
     */
    takeTops() {
        const ret = wasm.wasmlandbatch_takeTops(this.__wbg_ptr);
        var v1 = getArrayI16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
}
if (Symbol.dispose) WasmLandBatch.prototype[Symbol.dispose] = WasmLandBatch.prototype.free;

/**
 * Makes the visible faces of snapshots. Knows the block states of one version and keeps nothing of the world.
 */
export class WasmMesher {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmMesherFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmmesher_free(ptr, 0);
    }
    /**
     * The traits of every block state, see `getBlockTraits`.
     * @param {Uint8Array} traits
     */
    constructor(traits) {
        const ptr0 = passArray8ToWasm0(traits, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmmesher_new(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0] >>> 0;
        WasmMesherFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * See `visible_faces`. `states` and `light` of a snapshot.
     * @param {Uint16Array} states
     * @param {Uint8Array} light
     * @param {boolean} lighting
     * @param {boolean} smooth
     * @returns {Uint32Array}
     */
    faces(states, light, lighting, smooth) {
        const ptr0 = passArray16ToWasm0(states, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(light, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmmesher_faces(this.__wbg_ptr, ptr0, len0, ptr1, len1, lighting, smooth);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v3 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v3;
    }
}
if (Symbol.dispose) WasmMesher.prototype[Symbol.dispose] = WasmMesher.prototype.free;

/**
 * The only copy of the world in the renderer: blocks, light and biomes, and what has to be meshed next.
 */
export class WasmWorld {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmWorldFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmworld_free(ptr, 0);
    }
    /**
     * @param {number} cx
     * @param {number} cz
     * @returns {boolean}
     */
    knowsLand(cx, cz) {
        const ret = wasm.wasmworld_knowsLand(this.__wbg_ptr, cx, cz);
        return ret !== 0;
    }
    /**
     * The mesh of the section was lost, it gets a new job.
     * @param {number} sx
     * @param {number} sy
     * @param {number} sz
     */
    meshAgain(sx, sy, sz) {
        wasm.wasmworld_meshAgain(this.__wbg_ptr, sx, sy, sz);
    }
    /**
     * The same for a chunk beyond the render distance: only what it looks like from far away is kept.
     * @param {number} cx
     * @param {number} cz
     * @param {Uint32Array} words
     */
    seeColumn(cx, cz, words) {
        const ptr0 = passArray32ToWasm0(words, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_seeColumn(this.__wbg_ptr, cx, cz, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Camera position in blocks and render distance in chunks.
     * @param {number} x
     * @param {number} y
     * @param {number} z
     * @param {number} distance
     */
    setCamera(x, y, z, distance) {
        wasm.wasmworld_setCamera(this.__wbg_ptr, x, y, z, distance);
    }
    /**
     * Sections without anything to draw since the last call: sx, sy, sz, revision, group, group size, sx, ...
     * @returns {Int32Array}
     */
    takeEmpty() {
        const ret = wasm.wasmworld_takeEmpty(this.__wbg_ptr);
        var v1 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * A column of any version, made by `packColumn`, see column_dump.rs.
     * @param {number} cx
     * @param {number} cz
     * @param {Uint32Array} words
     * @param {number} now
     */
    loadColumn(cx, cz, words, now) {
        const ptr0 = passArray32ToWasm0(words, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_loadColumn(this.__wbg_ptr, cx, cz, ptr0, len0, now);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number}
     */
    get memoryBytes() {
        const ret = wasm.wasmworld_memoryBytes(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * The page wants the land of these chunks (cx, cz, cx, ...). Returns the ones that are not known.
     * @param {Int32Array} chunks
     * @returns {Int32Array}
     */
    requestLand(chunks) {
        const ptr0 = passArray32ToWasm0(chunks, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_requestLand(this.__wbg_ptr, ptr0, len0);
        var v2 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v2;
    }
    /**
     * The same order, block light in the low half, sky light in the high half. One entry when all are equal.
     * @param {number} sx
     * @param {number} sy
     * @param {number} sz
     * @returns {Uint8Array | undefined}
     */
    sectionLight(sx, sy, sz) {
        const ret = wasm.wasmworld_sectionLight(this.__wbg_ptr, sx, sy, sz);
        let v1;
        if (ret[0] !== 0) {
            v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        }
        return v1;
    }
    /**
     * @param {number} cx
     * @param {number} cz
     */
    unloadColumn(cx, cz) {
        wasm.wasmworld_unloadColumn(this.__wbg_ptr, cx, cz);
    }
    /**
     * Other block models or mesher settings: all sections get a new job.
     */
    meshAllAgain() {
        wasm.wasmworld_meshAllAgain(this.__wbg_ptr);
    }
    /**
     * 4096 blocks, x + z * 16 + y * 256.
     * @param {number} sx
     * @param {number} sy
     * @param {number} sz
     * @returns {Uint16Array | undefined}
     */
    sectionStates(sx, sy, sz) {
        const ret = wasm.wasmworld_sectionStates(this.__wbg_ptr, sx, sy, sz);
        let v1;
        if (ret[0] !== 0) {
            v1 = getArrayU16FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        }
        return v1;
    }
    /**
     * Section y (blocks / 16) below which nothing is meshed.
     * @param {number} sy
     */
    setLowestSection(sy) {
        wasm.wasmworld_setLowestSection(this.__wbg_ptr, sy);
    }
    /**
     * `emission`, `light_block`, `faces`: the light tables of the version (lightTablesRuntime.ts), empty when there are none: then
     * light only comes from the server. `traits`: of every block state, see `getBlockTraits`.
     * `use_server_light`: off means all light is calculated here.
     * `light_has_own_packets`: 1.14 to 1.17, a column without light waits for its light packet.
     * @param {number} world_min_y
     * @param {number} world_height
     * @param {boolean} has_sky_light
     * @param {boolean} use_server_light
     * @param {boolean} light_has_own_packets
     * @param {Uint8Array} emission
     * @param {Uint8Array} light_block
     * @param {Uint32Array} faces
     * @param {Uint8Array} traits
     */
    constructor(world_min_y, world_height, has_sky_light, use_server_light, light_has_own_packets, emission, light_block, faces, traits) {
        const ptr0 = passArray8ToWasm0(emission, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(light_block, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray32ToWasm0(faces, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passArray8ToWasm0(traits, wasm.__wbindgen_malloc);
        const len3 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_new(world_min_y, world_height, has_sky_light, use_server_light, light_has_own_packets, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0] >>> 0;
        WasmWorldFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * One piece of light work. 0: call again, more than 0: call again after this many milliseconds, -1: nothing left to do.
     * @param {number} now
     * @returns {number}
     */
    work(now) {
        const ret = wasm.wasmworld_work(this.__wbg_ptr, now);
        return ret;
    }
    /**
     * Block light in the low half, sky light in the high half, -1 where it is not known.
     * @param {number} x
     * @param {number} y
     * @param {number} z
     * @returns {number}
     */
    light(x, y, z) {
        const ret = wasm.wasmworld_light(this.__wbg_ptr, x, y, z);
        return ret;
    }
    /**
     * For F3: loaded columns, lit by the server, calculated, waited for the server's light in vain, changed blocks relit,
     * mesh jobs given out, sections without anything to draw, sections waiting for a job, chunks of known land.
     * @returns {Uint32Array}
     */
    stats() {
        const ret = wasm.wasmworld_stats(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * The next section to mesh.
     * @param {number} now
     * @returns {WorldSnapshot | undefined}
     */
    nextJob(now) {
        const ret = wasm.wasmworld_nextJob(this.__wbg_ptr, now);
        return ret === 0 ? undefined : WorldSnapshot.__wrap(ret);
    }
    /**
     * 0 when the section is not loaded.
     * @param {number} sx
     * @param {number} sy
     * @param {number} sz
     * @returns {number}
     */
    revision(sx, sy, sz) {
        const ret = wasm.wasmworld_revision(this.__wbg_ptr, sx, sy, sz);
        return ret >>> 0;
    }
    /**
     * On: keeps what every chunk looks like from far away, also after it was unloaded. Off: forgets it.
     * @param {boolean} on
     */
    setLand(on) {
        wasm.wasmworld_setLand(this.__wbg_ptr, on);
    }
    /**
     * Section coordinates (blocks / 16). Undefined when the section is not loaded.
     * @param {number} sx
     * @param {number} sy
     * @param {number} sz
     * @returns {WorldSnapshot | undefined}
     */
    snapshot(sx, sy, sz) {
        const ret = wasm.wasmworld_snapshot(this.__wbg_ptr, sx, sy, sz);
        return ret === 0 ? undefined : WorldSnapshot.__wrap(ret);
    }
    /**
     * World y of the highest visible block per block column, x + z * 16, -32768 where there is none.
     * @param {number} cx
     * @param {number} cz
     * @returns {Int16Array | undefined}
     */
    heightmap(cx, cz) {
        const ret = wasm.wasmworld_heightmap(this.__wbg_ptr, cx, cz);
        let v1;
        if (ret[0] !== 0) {
            v1 = getArrayI16FromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        }
        return v1;
    }
    /**
     * The state that was there, -1 when the place is not loaded. `urgent`: the player is waiting for it.
     * @param {number} x
     * @param {number} y
     * @param {number} z
     * @param {number} state
     * @param {boolean} urgent
     * @returns {number}
     */
    setBlock(x, y, z, state, urgent) {
        const ret = wasm.wasmworld_setBlock(this.__wbg_ptr, x, y, z, state, urgent);
        return ret;
    }
    /**
     * Land of up to `limit` chunks that is new or was asked for, nearest first.
     * @param {number} limit
     * @returns {WasmLandBatch | undefined}
     */
    takeLand(limit) {
        const ret = wasm.wasmworld_takeLand(this.__wbg_ptr, limit);
        return ret === 0 ? undefined : WasmLandBatch.__wrap(ret);
    }
}
if (Symbol.dispose) WasmWorld.prototype[Symbol.dispose] = WasmWorld.prototype.free;

/**
 * One mesh job. The arrays are copies, reading a property twice copies twice.
 */
export class WorldSnapshot {
    static __wrap(ptr) {
        ptr = ptr >>> 0;
        const obj = Object.create(WorldSnapshot.prototype);
        obj.__wbg_ptr = ptr;
        WorldSnapshotFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WorldSnapshotFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_worldsnapshot_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get groupSize() {
        const ret = wasm.worldsnapshot_groupSize(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * 18² entries or none, see `Snapshot::water_below`.
     * @returns {Uint8Array}
     */
    get waterBelow() {
        const ret = wasm.worldsnapshot_waterBelow(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {number}
     */
    get missingColumns() {
        const ret = wasm.worldsnapshot_missingColumns(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * Section coordinates (blocks / 16).
     * @returns {number}
     */
    get sx() {
        const ret = wasm.worldsnapshot_sx(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get sy() {
        const ret = wasm.worldsnapshot_sy(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get sz() {
        const ret = wasm.worldsnapshot_sz(this.__wbg_ptr);
        return ret;
    }
    /**
     * Sections with the same group have to be shown in the same frame. 0: no group.
     * @returns {number}
     */
    get group() {
        const ret = wasm.worldsnapshot_group(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * The same cells: block light in the low half, sky light in the high half.
     * @returns {Uint8Array}
     */
    get light() {
        const ret = wasm.worldsnapshot_light(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * 1, 64 or 256 entries, see `Snapshot::biomes`.
     * @returns {Uint16Array}
     */
    get biomes() {
        const ret = wasm.worldsnapshot_biomes(this.__wbg_ptr);
        var v1 = getArrayU16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * 18³ block states, x + z * 18 + y * 324, starting one block before the section.
     * @returns {Uint16Array}
     */
    get states() {
        const ret = wasm.worldsnapshot_states(this.__wbg_ptr);
        var v1 = getArrayU16FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 2, 2);
        return v1;
    }
    /**
     * @returns {number}
     */
    get revision() {
        const ret = wasm.worldsnapshot_revision(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) WorldSnapshot.prototype[Symbol.dispose] = WorldSnapshot.prototype.free;

const EXPECTED_RESPONSE_TYPES = new Set(['basic', 'cors', 'default']);

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && EXPECTED_RESPONSE_TYPES.has(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else {
                    throw e;
                }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }
}

function __wbg_get_imports() {
    const imports = {};
    imports.wbg = {};
    imports.wbg.__wbg_Error_52673b7de5a0ca89 = function(arg0, arg1) {
        const ret = Error(getStringFromWasm0(arg0, arg1));
        return ret;
    };
    imports.wbg.__wbg___wbindgen_throw_dd24417ed36fc46e = function(arg0, arg1) {
        throw new Error(getStringFromWasm0(arg0, arg1));
    };
    imports.wbg.__wbindgen_init_externref_table = function() {
        const table = wasm.__wbindgen_externrefs;
        const offset = table.grow(4);
        table.set(0, undefined);
        table.set(offset + 0, undefined);
        table.set(offset + 1, null);
        table.set(offset + 2, true);
        table.set(offset + 3, false);
    };

    return imports;
}

function __wbg_finalize_init(instance, module) {
    wasm = instance.exports;
    __wbg_init.__wbindgen_wasm_module = module;
    cachedInt16ArrayMemory0 = null;
    cachedInt32ArrayMemory0 = null;
    cachedUint16ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;


    wasm.__wbindgen_start();
    return wasm;
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (typeof module !== 'undefined') {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (typeof module_or_path !== 'undefined') {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (typeof module_or_path === 'undefined') {
        module_or_path = new URL('wasm_mesher_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync };
export default __wbg_init;
