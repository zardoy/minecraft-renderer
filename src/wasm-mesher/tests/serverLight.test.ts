import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import Chunks from 'prismarine-chunk'
import MinecraftData from 'minecraft-data'
import { buildLightTables, type LightBlockData } from '../../lighting/tables/lightTablesRuntime'
import { packColumn } from '../../world-mesher/packColumn'

// 5x5 chunks as a 1.17.1 server sent them. The light we calculate from the blocks alone has to be the light of the server.

const VERSION = '1.17.1'
const SIZE = 5
const HEIGHT = 256
const here = dirname(fileURLToPath(import.meta.url))

type Long = [high: number, low: number]
type RecordedColumn = { x: number; z: number; bitMap: Long[]; blocks: Buffer; lightPacket: Buffer }

const readFixture = (): RecordedColumn[] => {
  const bytes = gunzipSync(readFileSync(join(here, '../../../chunk-packet-fixtures/server-light-1.17.1.bin.gz')))
  let at = 0
  const int = () => bytes.readInt32LE((at += 4) - 4)
  const block = () => {
    const length = int()
    return bytes.subarray(at, (at += length))
  }
  return Array.from({ length: int() }, () => {
    const [x, z] = [int(), int()]
    const bitMap = Array.from({ length: int() / 2 }, (): Long => {
      const low = int()
      return [int(), low]
    })
    return { x, z, bitMap, blocks: block(), lightPacket: block() }
  })
}

/** Arguments for `loadParsedLight` from the raw `update_light` packet. */
const readLightPacket = (packet: Buffer) => {
  let at = 0
  const varInt = () => {
    let value = 0
    for (let shift = 0; ; shift += 7) {
      const byte = packet[at++]!
      value |= (byte & 127) << shift
      if (byte < 128) return value
    }
  }
  const mask = () => Array.from({ length: varInt() }, (): Long => [packet.readInt32BE((at += 8) - 8), packet.readInt32BE(at - 4)])
  const sections = () =>
    Array.from({ length: varInt() }, () => {
      const length = varInt()
      return packet.subarray(at, (at += length))
    })
  for (const _ of ['packet id', 'x', 'z']) varInt()
  at++ // trust edges
  const [sky, block, emptySky, emptyBlock] = [mask(), mask(), mask(), mask()]
  return [sections(), sections(), sky, block, emptySky, emptyBlock]
}

describe('light calculated from the blocks', () => {
  it('is the light of the server', async () => {
    const wasm = await import('../runtime-build/wasm_mesher.js')
    wasm.initSync({ module: readFileSync(join(here, '../runtime-build/wasm_mesher_bg.wasm')) })
    const mcData = MinecraftData(VERSION)
    const { emission, opacity, faces } = buildLightTables(VERSION, mcData.blocksArray as unknown as LightBlockData[])
    const none = new Uint8Array()
    // only for meshing
    const traits = new Uint8Array(1 << 16)
    const calculated = new wasm.WasmWorld(0, HEIGHT, true, false, false, emission, opacity, faces, traits)
    // without tables nothing is calculated, only the packets count
    const server = new wasm.WasmWorld(0, HEIGHT, true, true, true, none, none, new Uint32Array(), traits)
    const columns = readFixture()
    expect(columns).toHaveLength(SIZE * SIZE)
    const Chunk = Chunks(VERSION) as any
    for (const { x, z, bitMap, blocks, lightPacket } of columns) {
      const column = new Chunk({ minY: 0, worldHeight: HEIGHT })
      column.load(blocks, bitMap)
      calculated.loadColumn(x, z, packColumn(column, 0, HEIGHT), 0)
      column.loadParsedLight(...readLightPacket(lightPacket))
      server.loadColumn(x, z, packColumn(column, 0, HEIGHT), 0)
    }
    for (const world of [calculated, server]) {
      world.setCamera(40, 64, 40, 8)
      while (world.work(0) === 0);
    }

    const counts = { byBlocks: 0, bySky: 0 }
    const examples: string[] = []
    // the outer ring gets light from chunks that were not recorded
    for (let x = 16; x < (SIZE - 1) * 16; x++) {
      for (let z = 16; z < (SIZE - 1) * 16; z++) {
        for (let y = 0; y < HEIGHT; y++) {
          const theirs = server.light(x, y, z)
          const ours = calculated.light(x, y, z)
          if (theirs & 15) counts.byBlocks++
          if (theirs >> 4) counts.bySky++
          if (ours === theirs) continue
          if (examples.length < 5) examples.push(`${x},${y},${z}: block, sky ${ours & 15},${ours >> 4} instead of ${theirs & 15},${theirs >> 4}`)
        }
      }
    }
    expect(counts.byBlocks).toBeGreaterThan(30_000)
    expect(counts.bySky).toBeGreaterThan(400_000)
    expect(examples).toEqual([])
    calculated.free()
    server.free()
  })
})
