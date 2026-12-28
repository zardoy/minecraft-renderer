import { readFileSync } from 'node:fs'
import Chunks from 'prismarine-chunk'
import { Vec3 } from 'vec3'
import { buildLightTables, loadLightTables } from '../lighting/tables/lightTablesRuntime'
import { BlockTrait, getBlockTraits, statesWith } from '../mesher-shared/blockTraits'
import type { MeshPort } from './worldHost'
import type { PageToMesh, PageToWorld, WorldOptions } from './messages'
import type { WorldClientWorker } from './worldClient'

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
    invisibleStates: statesWith(getBlockTraits(TEST_VERSION), BlockTrait.invisible)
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

/** A worker that does nothing but remember what it was told. */
/** `Message`: what the page sends to it. */
export class FakeWorker<Message extends { type: string } = any> implements WorldClientWorker {
  sent: Message[] = []
  terminated = false
  onmessage: Worker['onmessage'] = null
  onerror: Worker['onerror'] = null

  constructor(readonly script: string) {}

  postMessage(message: unknown) {
    this.sent.push(message as Message)
  }

  terminate() {
    this.terminated = true
  }

  receive(data: unknown) {
    this.onmessage?.call(this as unknown as Worker, { data } as MessageEvent)
  }

  fail(message: string) {
    this.onerror?.call(this as any, { message } as ErrorEvent)
  }

  /** What came since the last call. */
  take<T extends Message['type']>(...types: T[]) {
    return this.sent.splice(0).filter((message): message is Extract<Message, { type: T }> => types.length === 0 || types.includes(message.type as T))
  }
}
