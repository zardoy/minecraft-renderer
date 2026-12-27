let wasm;

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function debugString(val) {
    // primitive types
    const type = typeof val;
    if (type == 'number' || type == 'boolean' || val == null) {
        return  `${val}`;
    }
    if (type == 'string') {
        return `"${val}"`;
    }
    if (type == 'symbol') {
        const description = val.description;
        if (description == null) {
            return 'Symbol';
        } else {
            return `Symbol(${description})`;
        }
    }
    if (type == 'function') {
        const name = val.name;
        if (typeof name == 'string' && name.length > 0) {
            return `Function(${name})`;
        } else {
            return 'Function';
        }
    }
    // objects
    if (Array.isArray(val)) {
        const length = val.length;
        let debug = '[';
        if (length > 0) {
            debug += debugString(val[0]);
        }
        for(let i = 1; i < length; i++) {
            debug += ', ' + debugString(val[i]);
        }
        debug += ']';
        return debug;
    }
    // Test for built-in
    const builtInMatches = /\[object ([^\]]+)\]/.exec(toString.call(val));
    let className;
    if (builtInMatches && builtInMatches.length > 1) {
        className = builtInMatches[1];
    } else {
        // Failed to match the standard '[object ClassName]'
        return toString.call(val);
    }
    if (className == 'Object') {
        // we're a user defined class or Object
        // JSON.stringify avoids problems with cycles, and is generally much
        // easier than looping through ownProperties of `val`.
        try {
            return 'Object(' + JSON.stringify(val) + ')';
        } catch (_) {
            return 'Object';
        }
    }
    // errors
    if (val instanceof Error) {
        return `${val.name}: ${val.message}\n${val.stack}`;
    }
    // TODO we could test for more things here, like `Set`s and `Map`s.
    return className;
}

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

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

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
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

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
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

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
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

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    }
}

let WASM_VECTOR_LEN = 0;

const JsLightEngineFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_jslightengine_free(ptr >>> 0, 1));

const WasmWorldFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmworld_free(ptr >>> 0, 1));

const WorldSnapshotFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_worldsnapshot_free(ptr >>> 0, 1));

export class JsLightEngine {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        JsLightEngineFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_jslightengine_free(ptr, 0);
    }
    /**
     * @param {any} event
     */
    pushEvent(event) {
        wasm.jslightengine_pushEvent(this.__wbg_ptr, event);
    }
    /**
     * @param {number} x
     * @param {number} y
     * @param {number} z
     * @returns {number}
     */
    getSkyLight(x, y, z) {
        const ret = wasm.jslightengine_getSkyLight(this.__wbg_ptr, x, y, z);
        return ret;
    }
    /**
     * @param {number} x
     * @param {number} y
     * @param {number} z
     * @returns {number}
     */
    getBlockLight(x, y, z) {
        const ret = wasm.jslightengine_getBlockLight(this.__wbg_ptr, x, y, z);
        return ret;
    }
    /**
     * @param {Uint8Array} emission
     * @param {Uint8Array} opacity
     */
    setLightTables(emission, opacity) {
        const ptr0 = passArray8ToWasm0(emission, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(opacity, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        wasm.jslightengine_setLightTables(this.__wbg_ptr, ptr0, len0, ptr1, len1);
    }
    /**
     * @returns {number}
     */
    get fallbackRelights() {
        const ret = wasm.jslightengine_fallbackRelights(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {Uint8Array} occupancy
     */
    setOcclusionTable(occupancy) {
        const ptr0 = passArray8ToWasm0(occupancy, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.jslightengine_setOcclusionTable(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {boolean} enabled
     */
    setSkyLightEnabled(enabled) {
        wasm.jslightengine_setSkyLightEnabled(this.__wbg_ptr, enabled);
    }
    /**
     * @returns {any}
     */
    pollCompletedPublication() {
        const ret = wasm.jslightengine_pollCompletedPublication(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} budget_ms
     * @returns {boolean}
     */
    step(budget_ms) {
        const ret = wasm.jslightengine_step(this.__wbg_ptr, budget_ms);
        return ret !== 0;
    }
    /**
     * @param {number} world_min_y
     * @param {number} world_height
     */
    constructor(world_min_y, world_height) {
        const ret = wasm.jslightengine_js_new(world_min_y, world_height);
        this.__wbg_ptr = ret >>> 0;
        JsLightEngineFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) JsLightEngine.prototype[Symbol.dispose] = JsLightEngine.prototype.free;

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
     * The mesh of the section was lost, it gets a new job.
     * @param {number} sx
     * @param {number} sy
     * @param {number} sz
     */
    meshAgain(sx, sy, sz) {
        wasm.wasmworld_meshAgain(this.__wbg_ptr, sx, sy, sz);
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
     * 1.16 and 1.17: the raw `update_light` packet. The column does not have to be there yet.
     * @param {Uint8Array} packet
     * @param {number} now
     */
    lightPacketV17(packet, now) {
        const ptr0 = passArray8ToWasm0(packet, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_lightPacketV17(this.__wbg_ptr, ptr0, len0, now);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Section y (blocks / 16) below which nothing is meshed.
     * @param {number} sy
     */
    setLowestSection(sy) {
        wasm.wasmworld_setLowestSection(this.__wbg_ptr, sy);
    }
    /**
     * 1.16 and 1.17: the section data of `map_chunk`. The light comes with `lightPacketV17`, before or after it.
     * @param {number} cx
     * @param {number} cz
     * @param {Uint8Array} chunk_data
     * @param {Uint32Array} bit_map
     * @param {number} block_bits
     * @param {Int32Array | null | undefined} biomes
     * @param {number} now
     */
    loadSectionsV16V17(cx, cz, chunk_data, bit_map, block_bits, biomes, now) {
        const ptr0 = passArray8ToWasm0(chunk_data, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray32ToWasm0(bit_map, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        var ptr2 = isLikeNone(biomes) ? 0 : passArray32ToWasm0(biomes, wasm.__wbindgen_malloc);
        var len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_loadSectionsV16V17(this.__wbg_ptr, cx, cz, ptr0, len0, ptr1, len1, block_bits, ptr2, len2, now);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * 1.18+: the raw `map_chunk` packet, light included. Returns the chunk coordinates.
     * @param {Uint8Array} packet
     * @param {number} protocol
     * @param {number} block_bits
     * @param {number} biome_bits
     * @param {number} now
     * @returns {Int32Array}
     */
    loadMapChunkV18Plus(packet, protocol, block_bits, biome_bits, now) {
        const ptr0 = passArray8ToWasm0(packet, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmworld_loadMapChunkV18Plus(this.__wbg_ptr, ptr0, len0, protocol, block_bits, biome_bits, now);
        if (ret[3]) {
            throw takeFromExternrefTable0(ret[2]);
        }
        var v2 = getArrayI32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v2;
    }
    /**
     * `emission`, `light_block`, `faces`: the light tables of the version (lightTablesRuntime.ts), empty when there are none: then
     * light only comes from the server. `invisible_states`: block states that are never drawn, like air.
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
     * @param {Uint16Array} invisible_states
     */
    constructor(world_min_y, world_height, has_sky_light, use_server_light, light_has_own_packets, emission, light_block, faces, invisible_states) {
        const ptr0 = passArray8ToWasm0(emission, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(light_block, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray32ToWasm0(faces, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ptr3 = passArray16ToWasm0(invisible_states, wasm.__wbindgen_malloc);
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
     * mesh jobs given out, sections without anything to draw, sections waiting for a job.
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
     * @returns {number}
     */
    get missingColumns() {
        const ret = wasm.worldsnapshot_missingColumns(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get missingSkyLight() {
        const ret = wasm.worldsnapshot_missingSkyLight(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get missingBlockLight() {
        const ret = wasm.worldsnapshot_missingBlockLight(this.__wbg_ptr);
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
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @returns {Float32Array}
 */
export function computeWireframeEdges(positions, indices) {
    const ptr0 = passArrayF32ToWasm0(positions, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray32ToWasm0(indices, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.computeWireframeEdges(ptr0, len0, ptr1, len1);
    var v3 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v3;
}

/**
 * Same as [`compute_wireframe_edges`] but accepts a `Uint16Array` of indices.
 *
 * Avoids the JS-side `new Uint32Array(uint16)` allocation when the assembled
 * section uses 16-bit indices (typical for sections with < 65k vertices).
 * @param {Float32Array} positions
 * @param {Uint16Array} indices
 * @returns {Float32Array}
 */
export function computeWireframeEdgesU16(positions, indices) {
    const ptr0 = passArrayF32ToWasm0(positions, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray16ToWasm0(indices, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.computeWireframeEdgesU16(ptr0, len0, ptr1, len1);
    var v3 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
    return v3;
}

/**
 * VITALY's path: parse 1.18+ dump + light → run the mesher → return ONLY the final
 * geometry. Avoids marshalling the intermediate ~300KB block_states/biomes/lights
 * arrays back to JS.
 *
 * Combines `parseChunkDump118FullColumnAll` and `generate_geometry` into one Rust call.
 * All `generate_geometry` parameters (mesher config, block-state lists) are accepted
 * unchanged.
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Uint8Array} dump_buffer
 * @param {Uint8Array} sky_light_concat
 * @param {Uint8Array} block_light_concat
 * @param {Uint32Array} sky_light_mask
 * @param {Uint32Array} block_light_mask
 * @param {Uint32Array} empty_sky_light_mask
 * @param {Uint32Array} empty_block_light_mask
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generateGeometryFromDump118(section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, dump_buffer, sky_light_concat, block_light_concat, sky_light_mask, block_light_mask, empty_sky_light_mask, empty_block_light_mask, num_sections, max_bits_per_block, max_bits_per_biome, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray8ToWasm0(dump_buffer, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(sky_light_concat, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(block_light_concat, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray32ToWasm0(sky_light_mask, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray32ToWasm0(block_light_mask, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray32ToWasm0(empty_sky_light_mask, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray32ToWasm0(empty_block_light_mask, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ptr7 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len7 = WASM_VECTOR_LEN;
    const ptr8 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len8 = WASM_VECTOR_LEN;
    const ptr9 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len9 = WASM_VECTOR_LEN;
    const ptr10 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len10 = WASM_VECTOR_LEN;
    const ptr11 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len11 = WASM_VECTOR_LEN;
    const ret = wasm.generateGeometryFromDump118(section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, num_sections, max_bits_per_block, max_bits_per_biome, ptr7, len7, ptr8, len8, ptr9, len9, ptr10, len10, ptr11, len11, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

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
 * @param {Uint8Array} raw_packet
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @param {number} protocol
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generateGeometryFromMapChunkV18Plus(raw_packet, num_sections, max_bits_per_block, max_bits_per_biome, protocol, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray8ToWasm0(raw_packet, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ret = wasm.generateGeometryFromMapChunkV18Plus(ptr0, len0, num_sections, max_bits_per_block, max_bits_per_biome, protocol, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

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
 * @param {Array<any>} raw_packets
 * @param {Uint32Array} num_sections_list
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @param {number} protocol
 * @param {Int32Array} chunk_xs
 * @param {Int32Array} chunk_zs
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generateGeometryFromMapChunkV18PlusMulti(raw_packets, num_sections_list, max_bits_per_block, max_bits_per_biome, protocol, chunk_xs, chunk_zs, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray32ToWasm0(num_sections_list, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray32ToWasm0(chunk_xs, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray32ToWasm0(chunk_zs, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ptr7 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len7 = WASM_VECTOR_LEN;
    const ret = wasm.generateGeometryFromMapChunkV18PlusMulti(raw_packets, ptr0, len0, max_bits_per_block, max_bits_per_biome, protocol, ptr1, len1, ptr2, len2, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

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
 * @param {Uint8Array} chunk_data
 * @param {Uint32Array} bit_map_lo_hi
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {Int32Array} biomes_cells
 * @param {number} default_biome
 * @param {Uint8Array} sky_light
 * @param {Uint8Array} block_light
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generateGeometryFromParsedV16V17(chunk_data, bit_map_lo_hi, num_sections, max_bits_per_block, biomes_cells, default_biome, sky_light, block_light, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray8ToWasm0(chunk_data, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray32ToWasm0(bit_map_lo_hi, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray32ToWasm0(biomes_cells, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray8ToWasm0(sky_light, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray8ToWasm0(block_light, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ptr7 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len7 = WASM_VECTOR_LEN;
    const ptr8 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len8 = WASM_VECTOR_LEN;
    const ptr9 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len9 = WASM_VECTOR_LEN;
    const ret = wasm.generateGeometryFromParsedV16V17(ptr0, len0, ptr1, len1, num_sections, max_bits_per_block, ptr2, len2, default_biome, ptr3, len3, ptr4, len4, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8, ptr9, len9, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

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
 * @param {Array<any>} chunk_data_list
 * @param {Uint32Array} bit_map_lo_hi
 * @param {Uint32Array} num_sections_list
 * @param {number} max_bits_per_block
 * @param {Array<any>} biomes_cells_list
 * @param {number} default_biome
 * @param {Array<any>} sky_light_list
 * @param {Array<any>} block_light_list
 * @param {Int32Array} chunk_xs
 * @param {Int32Array} chunk_zs
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generateGeometryFromParsedV16V17Multi(chunk_data_list, bit_map_lo_hi, num_sections_list, max_bits_per_block, biomes_cells_list, default_biome, sky_light_list, block_light_list, chunk_xs, chunk_zs, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray32ToWasm0(bit_map_lo_hi, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray32ToWasm0(num_sections_list, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray32ToWasm0(chunk_xs, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray32ToWasm0(chunk_zs, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ptr7 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len7 = WASM_VECTOR_LEN;
    const ptr8 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len8 = WASM_VECTOR_LEN;
    const ret = wasm.generateGeometryFromParsedV16V17Multi(chunk_data_list, ptr0, len0, ptr1, len1, max_bits_per_block, biomes_cells_list, default_biome, sky_light_list, block_light_list, ptr2, len2, ptr3, len3, section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

/**
 * Main entry point for generating geometry
 *
 * Input: Serialized chunk data as TypedArrays
 * Output: Geometry data (positions, normals, colors, uvs, indices)
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Uint16Array} block_states
 * @param {Uint8Array} block_light
 * @param {Uint8Array} sky_light
 * @param {Uint8Array} biomes
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generate_geometry(section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, block_states, block_light, sky_light, biomes, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray16ToWasm0(block_states, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(block_light, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(sky_light, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray8ToWasm0(biomes, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ptr7 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len7 = WASM_VECTOR_LEN;
    const ptr8 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len8 = WASM_VECTOR_LEN;
    const ret = wasm.generate_geometry(section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

/**
 * @param {number} section_x
 * @param {number} section_y
 * @param {number} section_z
 * @param {number} section_height
 * @param {number} world_min_y
 * @param {number} world_max_y
 * @param {number} section_data_start_y
 * @param {Int32Array} chunk_xs
 * @param {Int32Array} chunk_zs
 * @param {Uint16Array} block_states
 * @param {Uint8Array} block_light
 * @param {Uint8Array} sky_light
 * @param {Uint8Array} biomes
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @param {number} sky_light_value
 * @returns {any}
 */
export function generate_geometry_multi(section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, chunk_xs, chunk_zs, block_states, block_light, sky_light, biomes, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting, sky_light_value) {
    const ptr0 = passArray32ToWasm0(chunk_xs, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray32ToWasm0(chunk_zs, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray16ToWasm0(block_states, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray8ToWasm0(block_light, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray8ToWasm0(sky_light, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray8ToWasm0(biomes, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ptr7 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len7 = WASM_VECTOR_LEN;
    const ptr8 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len8 = WASM_VECTOR_LEN;
    const ptr9 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len9 = WASM_VECTOR_LEN;
    const ptr10 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len10 = WASM_VECTOR_LEN;
    const ret = wasm.generate_geometry_multi(section_x, section_y, section_z, section_height, world_min_y, world_max_y, section_data_start_y, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, ptr7, len7, ptr8, len8, ptr9, len9, ptr10, len10, enable_lighting, smooth_lighting, sky_light_value);
    return ret;
}

/**
 * Faces of a section from a snapshot, the same result type as `generate_geometry`.
 * @param {number} sx
 * @param {number} sy
 * @param {number} sz
 * @param {Uint16Array} states
 * @param {Uint8Array} light
 * @param {Uint16Array} invisible_blocks
 * @param {Uint16Array} transparent_blocks
 * @param {Uint16Array} no_ao_blocks
 * @param {Uint16Array} cull_identical_blocks
 * @param {Uint16Array} occluding_blocks
 * @param {boolean} enable_lighting
 * @param {boolean} smooth_lighting
 * @returns {any}
 */
export function meshSnapshot(sx, sy, sz, states, light, invisible_blocks, transparent_blocks, no_ao_blocks, cull_identical_blocks, occluding_blocks, enable_lighting, smooth_lighting) {
    const ptr0 = passArray16ToWasm0(states, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(light, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray16ToWasm0(invisible_blocks, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray16ToWasm0(transparent_blocks, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray16ToWasm0(no_ao_blocks, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray16ToWasm0(cull_identical_blocks, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray16ToWasm0(occluding_blocks, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ret = wasm.meshSnapshot(sx, sy, sz, ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, enable_lighting, smooth_lighting);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * Parse a 1.18+ Minecraft chunk dump (column.dump() output).
 *
 * Returns an object: { blockStates: Uint16Array, biomes: Uint8Array, bytesRead: number }.
 * Throws on parse error.
 * @param {Uint8Array} buffer
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @returns {any}
 */
export function parseChunkDump118(buffer, num_sections, max_bits_per_block, max_bits_per_biome) {
    const ptr0 = passArray8ToWasm0(buffer, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.parseChunkDump118(ptr0, len0, num_sections, max_bits_per_block, max_bits_per_biome);
    return ret;
}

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
 * @param {Uint8Array} buffer
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @returns {any}
 */
export function parseChunkDump118FullColumn(buffer, num_sections, max_bits_per_block, max_bits_per_biome) {
    const ptr0 = passArray8ToWasm0(buffer, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.parseChunkDump118FullColumn(ptr0, len0, num_sections, max_bits_per_block, max_bits_per_biome);
    return ret;
}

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
 * @param {Uint8Array} dump_buffer
 * @param {Uint8Array} sky_light_concat
 * @param {Uint8Array} block_light_concat
 * @param {Uint32Array} sky_light_mask
 * @param {Uint32Array} block_light_mask
 * @param {Uint32Array} empty_sky_light_mask
 * @param {Uint32Array} empty_block_light_mask
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @returns {any}
 */
export function parseChunkDump118FullColumnAll(dump_buffer, sky_light_concat, block_light_concat, sky_light_mask, block_light_mask, empty_sky_light_mask, empty_block_light_mask, num_sections, max_bits_per_block, max_bits_per_biome) {
    const ptr0 = passArray8ToWasm0(dump_buffer, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(sky_light_concat, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray8ToWasm0(block_light_concat, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passArray32ToWasm0(sky_light_mask, wasm.__wbindgen_malloc);
    const len3 = WASM_VECTOR_LEN;
    const ptr4 = passArray32ToWasm0(block_light_mask, wasm.__wbindgen_malloc);
    const len4 = WASM_VECTOR_LEN;
    const ptr5 = passArray32ToWasm0(empty_sky_light_mask, wasm.__wbindgen_malloc);
    const len5 = WASM_VECTOR_LEN;
    const ptr6 = passArray32ToWasm0(empty_block_light_mask, wasm.__wbindgen_malloc);
    const len6 = WASM_VECTOR_LEN;
    const ret = wasm.parseChunkDump118FullColumnAll(ptr0, len0, ptr1, len1, ptr2, len2, ptr3, len3, ptr4, len4, ptr5, len5, ptr6, len6, num_sections, max_bits_per_block, max_bits_per_biome);
    return ret;
}

/**
 * PoC bench helper: parse dump but return ONLY a checksum (no Uint16Array marshalling).
 * Lets us isolate raw parse cost from the JS<->WASM boundary cost.
 * @param {Uint8Array} buffer
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @returns {number}
 */
export function parseChunkDump118NoMarshal(buffer, num_sections, max_bits_per_block, max_bits_per_biome) {
    const ptr0 = passArray8ToWasm0(buffer, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.parseChunkDump118NoMarshal(ptr0, len0, num_sections, max_bits_per_block, max_bits_per_biome);
    return ret;
}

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
 * @param {Uint8Array} chunk_data
 * @param {Uint32Array} bit_map_lo_hi
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {Int32Array} biomes_cells
 * @param {number} default_biome
 * @returns {any}
 */
export function parseChunkSectionsV16V17(chunk_data, bit_map_lo_hi, num_sections, max_bits_per_block, biomes_cells, default_biome) {
    const ptr0 = passArray8ToWasm0(chunk_data, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray32ToWasm0(bit_map_lo_hi, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passArray32ToWasm0(biomes_cells, wasm.__wbindgen_malloc);
    const len2 = WASM_VECTOR_LEN;
    const ret = wasm.parseChunkSectionsV16V17(ptr0, len0, ptr1, len1, num_sections, max_bits_per_block, ptr2, len2, default_biome);
    return ret;
}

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
 * @param {Uint8Array} raw_packet
 * @param {number} num_sections
 * @param {number} max_bits_per_block
 * @param {number} max_bits_per_biome
 * @param {number} protocol
 * @returns {any}
 */
export function parseMapChunkV18Plus(raw_packet, num_sections, max_bits_per_block, max_bits_per_biome, protocol) {
    const ptr0 = passArray8ToWasm0(raw_packet, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.parseMapChunkV18Plus(ptr0, len0, num_sections, max_bits_per_block, max_bits_per_biome, protocol);
    return ret;
}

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
 * @param {Uint8Array} raw_packet
 * @param {number} num_sections
 * @returns {any}
 */
export function parseUpdateLightV17(raw_packet, num_sections) {
    const ptr0 = passArray8ToWasm0(raw_packet, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.parseUpdateLightV17(ptr0, len0, num_sections);
    return ret;
}

/**
 * Unpack a single light section (2048 bytes, BitArrayNoSpan bpv=4) into 4096 nibble values.
 * @param {Uint8Array} buffer
 * @returns {Uint8Array}
 */
export function unpackLightSection118(buffer) {
    const ptr0 = passArray8ToWasm0(buffer, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.unpackLightSection118(ptr0, len0);
    var v2 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
    wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
    return v2;
}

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
    imports.wbg.__wbg_String_8f0eb39a4a4c2f66 = function(arg0, arg1) {
        const ret = String(arg1);
        const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
        getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
    };
    imports.wbg.__wbg___wbindgen_boolean_get_dea25b33882b895b = function(arg0) {
        const v = arg0;
        const ret = typeof(v) === 'boolean' ? v : undefined;
        return isLikeNone(ret) ? 0xFFFFFF : ret ? 1 : 0;
    };
    imports.wbg.__wbg___wbindgen_debug_string_adfb662ae34724b6 = function(arg0, arg1) {
        const ret = debugString(arg1);
        const ptr1 = passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len1 = WASM_VECTOR_LEN;
        getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
        getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
    };
    imports.wbg.__wbg___wbindgen_is_null_dfda7d66506c95b5 = function(arg0) {
        const ret = arg0 === null;
        return ret;
    };
    imports.wbg.__wbg___wbindgen_is_undefined_f6b95eab589e0269 = function(arg0) {
        const ret = arg0 === undefined;
        return ret;
    };
    imports.wbg.__wbg___wbindgen_number_get_9619185a74197f95 = function(arg0, arg1) {
        const obj = arg1;
        const ret = typeof(obj) === 'number' ? obj : undefined;
        getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
        getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
    };
    imports.wbg.__wbg___wbindgen_string_get_a2a31e16edf96e42 = function(arg0, arg1) {
        const obj = arg1;
        const ret = typeof(obj) === 'string' ? obj : undefined;
        var ptr1 = isLikeNone(ret) ? 0 : passStringToWasm0(ret, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        var len1 = WASM_VECTOR_LEN;
        getDataViewMemory0().setInt32(arg0 + 4 * 1, len1, true);
        getDataViewMemory0().setInt32(arg0 + 4 * 0, ptr1, true);
    };
    imports.wbg.__wbg___wbindgen_throw_dd24417ed36fc46e = function(arg0, arg1) {
        throw new Error(getStringFromWasm0(arg0, arg1));
    };
    imports.wbg.__wbg_get_6b7bd52aca3f9671 = function(arg0, arg1) {
        const ret = arg0[arg1 >>> 0];
        return ret;
    };
    imports.wbg.__wbg_get_af9dab7e9603ea93 = function() { return handleError(function (arg0, arg1) {
        const ret = Reflect.get(arg0, arg1);
        return ret;
    }, arguments) };
    imports.wbg.__wbg_instanceof_Int32Array_b6281022039fba32 = function(arg0) {
        let result;
        try {
            result = arg0 instanceof Int32Array;
        } catch (_) {
            result = false;
        }
        const ret = result;
        return ret;
    };
    imports.wbg.__wbg_instanceof_Uint8Array_da54ccc9d3e09434 = function(arg0) {
        let result;
        try {
            result = arg0 instanceof Uint8Array;
        } catch (_) {
            result = false;
        }
        const ret = result;
        return ret;
    };
    imports.wbg.__wbg_length_22ac23eaec9d8053 = function(arg0) {
        const ret = arg0.length;
        return ret;
    };
    imports.wbg.__wbg_length_497fc8f401ac8b1c = function(arg0) {
        const ret = arg0.length;
        return ret;
    };
    imports.wbg.__wbg_length_89c3414ed7f0594d = function(arg0) {
        const ret = arg0.length;
        return ret;
    };
    imports.wbg.__wbg_length_ab53989976907f11 = function(arg0) {
        const ret = arg0.length;
        return ret;
    };
    imports.wbg.__wbg_new_1ba21ce319a06297 = function() {
        const ret = new Object();
        return ret;
    };
    imports.wbg.__wbg_new_25f239778d6112b9 = function() {
        const ret = new Array();
        return ret;
    };
    imports.wbg.__wbg_new_6421f6084cc5bc5a = function(arg0) {
        const ret = new Uint8Array(arg0);
        return ret;
    };
    imports.wbg.__wbg_new_9f7fd5c3a6ba7298 = function(arg0) {
        const ret = new Uint16Array(arg0);
        return ret;
    };
    imports.wbg.__wbg_new_from_slice_e6bd3cfb5a35313d = function(arg0, arg1) {
        const ret = new Int32Array(getArrayI32FromWasm0(arg0, arg1));
        return ret;
    };
    imports.wbg.__wbg_new_with_length_1e8603a5c71d4e06 = function(arg0) {
        const ret = new Int32Array(arg0 >>> 0);
        return ret;
    };
    imports.wbg.__wbg_new_with_length_202b3db94ba5fc86 = function(arg0) {
        const ret = new Uint32Array(arg0 >>> 0);
        return ret;
    };
    imports.wbg.__wbg_new_with_length_aa5eaf41d35235e5 = function(arg0) {
        const ret = new Uint8Array(arg0 >>> 0);
        return ret;
    };
    imports.wbg.__wbg_new_with_length_d7142aa2b68069a8 = function(arg0) {
        const ret = new Uint16Array(arg0 >>> 0);
        return ret;
    };
    imports.wbg.__wbg_now_69d776cd24f5215b = function() {
        const ret = Date.now();
        return ret;
    };
    imports.wbg.__wbg_prototypesetcall_b0bea5f39077cfd3 = function(arg0, arg1, arg2) {
        Uint16Array.prototype.set.call(getArrayU16FromWasm0(arg0, arg1), arg2);
    };
    imports.wbg.__wbg_prototypesetcall_dd07c344a74d4bfd = function(arg0, arg1, arg2) {
        Int32Array.prototype.set.call(getArrayI32FromWasm0(arg0, arg1), arg2);
    };
    imports.wbg.__wbg_prototypesetcall_dfe9b766cdc1f1fd = function(arg0, arg1, arg2) {
        Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
    };
    imports.wbg.__wbg_push_7d9be8f38fc13975 = function(arg0, arg1) {
        const ret = arg0.push(arg1);
        return ret;
    };
    imports.wbg.__wbg_set_169e13b608078b7b = function(arg0, arg1, arg2) {
        arg0.set(getArrayU8FromWasm0(arg1, arg2));
    };
    imports.wbg.__wbg_set_3f1d0b984ed272ed = function(arg0, arg1, arg2) {
        arg0[arg1] = arg2;
    };
    imports.wbg.__wbg_set_781438a03c0c3c81 = function() { return handleError(function (arg0, arg1, arg2) {
        const ret = Reflect.set(arg0, arg1, arg2);
        return ret;
    }, arguments) };
    imports.wbg.__wbg_set_7df433eea03a5c14 = function(arg0, arg1, arg2) {
        arg0[arg1 >>> 0] = arg2;
    };
    imports.wbg.__wbg_set_bb0c6a7fe60d81b5 = function(arg0, arg1, arg2) {
        arg0.set(getArrayU16FromWasm0(arg1, arg2));
    };
    imports.wbg.__wbg_set_e7cd108182596b7f = function(arg0, arg1, arg2) {
        arg0.set(getArrayU32FromWasm0(arg1, arg2));
    };
    imports.wbg.__wbindgen_cast_2241b6af4c4b2941 = function(arg0, arg1) {
        // Cast intrinsic for `Ref(String) -> Externref`.
        const ret = getStringFromWasm0(arg0, arg1);
        return ret;
    };
    imports.wbg.__wbindgen_cast_4625c577ab2ec9ee = function(arg0) {
        // Cast intrinsic for `U64 -> Externref`.
        const ret = BigInt.asUintN(64, arg0);
        return ret;
    };
    imports.wbg.__wbindgen_cast_d6cd19b81560fd6e = function(arg0) {
        // Cast intrinsic for `F64 -> Externref`.
        const ret = arg0;
        return ret;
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
    cachedDataViewMemory0 = null;
    cachedFloat32ArrayMemory0 = null;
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
