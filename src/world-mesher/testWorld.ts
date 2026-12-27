import { readFileSync } from 'node:fs'
import Chunks from 'prismarine-chunk'
import { Vec3 } from 'vec3'
import { buildLightTables, loadLightTables } from '../lighting/tables/lightTablesRuntime'
import { getBlockMeta } from '../wasm-mesher/bridge/convertChunk'
import type { MeshPort } from './worldHost'
import type { WorldOptions } from './messages'

/** Helpers of the tests in this folder. */

export const loadTestWasm = async () => {
  const wasm = await import('../wasm-mesher/runtime-build/wasm_mesher.js')
  wasm.initSync({ module: readFileSync(new URL('../wasm-mesher/runtime-build/wasm_mesher_bg.wasm', import.meta.url)) })
  return wasm
}

export const makeRandom = (seed: number) => () => {
  seed = (Math.imul(seed ^ (seed >>> 15), 0x2c_1b_3c_6d) + 0x9e_37_79_b9) | 0
  let t = Math.imul(seed ^ (seed >>> 13), 0x85_eb_ca_6b)
  t ^= t >>> 16
  return (t >>> 0) / 4_294_967_296
}

let tables: ReturnType<typeof buildLightTables> | undefined

export const TEST_VERSION = '1.21.4'

export const testWorldOptions = (id: number, height = 48): WorldOptions => {
  tables ??= loadLightTables(TEST_VERSION)
  return {
    id,
    minY: 0,
    height,
    lowestSection: 0,
    light: { hasSkyLight: true, useServerLight: true, lightHasOwnPackets: false, tables },
    invisibleStates: getBlockMeta(TEST_VERSION).invisibleBlocks
  }
}

export const makeChunk = (states: Iterable<[x: number, y: number, z: number, state: number]>, height = 48) => {
  const chunk = new (Chunks(TEST_VERSION) as any)({ minY: 0, worldHeight: height })
  for (const [x, y, z, state] of states) chunk.setBlockStateId(new Vec3(x, y, z), state)
  return chunk
}

/** The two ends of a message channel without a thread in between. Messages wait in `sent` until the test takes them. */
export class FakePort implements MeshPort {
  sent: any[] = []
  closed = false
  onmessage: MessagePort['onmessage'] = null

  postMessage(message: unknown) {
    this.sent.push(message)
  }

  close() {
    this.closed = true
  }

  receive(data: unknown) {
    this.onmessage?.call(this as unknown as MessagePort, { data } as MessageEvent)
  }
}
