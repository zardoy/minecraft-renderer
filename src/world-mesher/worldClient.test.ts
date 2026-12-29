import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MESH_WORKER_SCRIPT, WORLD_WORKER_SCRIPT, type MeshResult, type WorldOptions } from './messages'
import type { SectionResult } from './sectionResults'
import { FakeWorker } from './testWorld'
import { WorldClient } from './worldClient'

const options: Omit<WorldOptions, 'id'> = {
  minY: 0,
  height: 32,
  lowestSection: 0,
  light: { hasSkyLight: true, useServerLight: true, lightHasOwnPackets: false },
  blockTraits: new Uint8Array()
}
const setup = { version: '1.21.4', mcData: {}, blockstatesModels: {}, blocksAtlas: { latest: {} }, config: {} as any }

describe('WorldClient', () => {
  let workers: FakeWorker[]
  let frames: SectionResult[][]
  let loaded: Set<string>
  let reloads: number
  let land: Array<[number, number, Uint32Array]>
  let landOutdated: number
  let clock: number
  /** Time it takes to show one section. */
  let showTime: number
  let client: WorldClient

  const running = (script: string) => workers.filter(worker => worker.script === script && !worker.terminated)
  const world = () => running(WORLD_WORKER_SCRIPT)[0]!
  const mesher = (index: number) => running(MESH_WORKER_SCRIPT)[index]!

  const geometry = (sx: number, revision: number, more: Partial<MeshResult> = {}): MeshResult => ({
    type: 'geometry',
    world: client.options!.id,
    sx,
    sy: 0,
    sz: 0,
    revision,
    group: 0,
    groupSize: 0,
    geometry: { name: `${sx} ${revision}` } as any,
    ms: 1,
    ...more
  })
  const shown = () => frames.splice(0).map(frame => frame.map(({ sx, revision }) => [sx, revision]))

  beforeEach(() => {
    vi.useFakeTimers()
    clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    workers = []
    frames = []
    reloads = 0
    land = []
    landOutdated = 0
    showTime = 0
    loaded = new Set(['0,0', '1,0', '2,0', '3,0'])
    client = new WorldClient({
      createWorker: script => {
        const worker = new FakeWorker(script)
        workers.push(worker)
        return worker
      },
      isLoaded: (sx, sz) => loaded.has(`${sx},${sz}`),
      show: results => {
        clock += showTime
        frames.push(results)
      },
      onHeightmap: () => {},
      onModelInfo: () => {},
      onLand: (...chunk) => land.push(chunk),
      onLandOutdated: () => landOutdated++,
      reloadChunks: () => reloads++
    })
    client.setWorkerCount(2)
    client.setSetup(setup)
    client.startWorld(options)
  })
  afterEach(() => {
    client.destroy()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('connects every mesh worker to the world worker and gives all of them the same setup', () => {
    expect(world().sent.map(message => message.type)).toEqual(['meshWorker', 'meshWorker', 'setup', 'world'])
    for (const index of [0, 1]) expect(mesher(index).sent.map(message => message.type)).toEqual(['world', 'setup'])
    client.setSetup(setup)
    expect(
      mesher(0)
        .take('setup')
        .map(message => message.setup)
    ).toEqual([1, 2])
    expect(
      world()
        .take('setup')
        .map(message => message.setup)
    ).toEqual([1, 2])
  })

  it('meshes everything again without touching the mesh workers', () => {
    world().take()
    mesher(0).take()
    client.meshAllAgain()
    expect(world().take('setup')).toEqual([{ type: 'setup', setup: 1 }])
    expect(mesher(0).sent).toEqual([])
  })

  it('starts and stops mesh workers, one always stays', () => {
    world().take()
    client.setWorkerCount(4)
    expect(running(MESH_WORKER_SCRIPT)).toHaveLength(4)
    expect(
      mesher(3)
        .take()
        .map(message => message.type)
    ).toEqual(['setup', 'world'])
    expect(
      world()
        .take('meshWorker')
        .map(message => message.index)
    ).toEqual([2, 3])
    client.setWorkerCount(0)
    expect(running(MESH_WORKER_SCRIPT)).toHaveLength(1)
    expect(
      world()
        .take('meshWorkerGone')
        .map(message => message.index)
    ).toEqual([3, 2, 1])
  })

  it('sends block changes that come together in one message, and before what comes after them', () => {
    world().take()
    client.setBlock(1, 2, 3, 4)
    client.setBlock(5, 6, 7, 8)
    expect(world().take()).toEqual([])
    vi.advanceTimersByTime(0)
    expect(
      world()
        .take('blocks')
        .map(message => [...message.blocks])
    ).toEqual([[1, 2, 3, 4, 5, 6, 7, 8]])
    client.setBlock(1, 2, 3, 0)
    client.unloadColumn(0, 0)
    client.setBlock(1, 2, 3, 9)
    client.loadColumn(0, 0, new Uint32Array(1))
    vi.advanceTimersByTime(10)
    expect(
      world()
        .take()
        .map(message => message.type)
    ).toEqual(['blocks', 'unload', 'blocks', 'column'])
  })

  it('block changes of the old world do not reach the new one', () => {
    client.setBlock(1, 2, 3, 4)
    client.startWorld(options)
    vi.advanceTimersByTime(10)
    expect(world().take('blocks')).toEqual([])
  })

  it('shows nothing of another world', () => {
    const late = geometry(0, 5)
    client.startWorld(options)
    mesher(0).receive(late)
    world().receive({ type: 'empty', world: late.world, sections: Int32Array.of(1, 0, 0, 6, 0, 0) })
    expect(shown()).toEqual([])
    mesher(0).receive(geometry(0, 1))
    world().receive({ type: 'empty', world: late.world + 1, sections: Int32Array.of(1, 0, 0, 2, 0, 0, 9, 0, 0, 3, 0, 0) })
    expect(shown()).toEqual([[[0, 1]], [[1, 2]]])
  })

  it('takes in as many sections as a frame has time for, but what the player changed at once', () => {
    showTime = 4
    for (const sx of [0, 1, 2, 3]) mesher(0).receive(geometry(sx, sx + 1))
    expect(shown()).toEqual([[[0, 1]], [[1, 2]]])
    expect(client.queued).toBe(2)
    mesher(0).receive(geometry(0, 10, { group: 1, groupSize: 2 }))
    mesher(1).receive(geometry(1, 11, { group: 1, groupSize: 2 }))
    expect(shown()).toEqual([
      [
        [0, 10],
        [1, 11]
      ]
    ])
    vi.advanceTimersByTime(0)
    expect(shown()).toEqual([[[2, 3]], [[3, 4]]])
    expect(client.queued).toBe(0)
  })

  it('a job that failed leaves what is shown, but its group does not wait for it', () => {
    mesher(0).receive(geometry(0, 10, { group: 1, groupSize: 2 }))
    mesher(1).receive(geometry(1, 11, { group: 1, groupSize: 2, geometry: undefined }))
    expect(frames[0]!.map(result => result.geometry === 'failed')).toEqual([false, true])
  })

  it('replaces a broken mesh worker', () => {
    const [broken, other] = running(MESH_WORKER_SCRIPT) as [FakeWorker, FakeWorker]
    world().take()
    broken.receive({ type: 'broken', message: 'unreachable' })
    expect(broken.terminated).toBe(true)
    expect(other.terminated).toBe(false)
    const [replacement] = running(MESH_WORKER_SCRIPT).filter(worker => worker !== other)
    expect(replacement!.take().map(message => message.type)).toEqual(['setup', 'world'])
    expect(
      world()
        .take('meshWorker')
        .map(message => message.index)
    ).toEqual([0])
    broken.receive(geometry(0, 5)) // was on its way
    expect(shown()).toEqual([])
    expect(reloads).toBe(0)
  })

  it('replaces a broken world worker and asks for all chunks again', () => {
    client.setCamera(1, 2, 3, 4)
    const broken = world()
    const old = client.options!.id
    for (const index of [0, 1]) mesher(index).take()
    broken.receive({ type: 'broken', message: 'unreachable' })
    expect(broken.terminated).toBe(true)
    expect(world()).not.toBe(broken)
    expect(world().sent.map(message => message.type)).toEqual(['setup', 'camera', 'meshWorker', 'meshWorker', 'world'])
    for (const index of [0, 1])
      expect(
        mesher(index)
          .take()
          .map(message => message.type)
      ).toEqual(['world'])
    expect(client.options!.id).toBeGreaterThan(old)
    expect(reloads).toBe(1)
  })

  it('a problem with one message replaces nothing', () => {
    world().receive({ type: 'problem', message: 'column: too short' })
    expect(workers.filter(worker => worker.terminated)).toEqual([])
    expect(console.error).toHaveBeenCalledOnce()
  })

  it('gives up when workers break again and again, the others go on', () => {
    for (let count = 0; count < 5; count++) mesher(0).fail('404')
    expect(client.failure).toBeUndefined()
    expect(running(MESH_WORKER_SCRIPT)).toHaveLength(2)
    world().take()
    mesher(0).fail('404')
    expect(client.failure).toBe('404')
    expect(running(MESH_WORKER_SCRIPT)).toHaveLength(1)
    expect(world().take('meshWorkerGone')).toHaveLength(1)
    client.setWorkerCount(3)
    expect(running(MESH_WORKER_SCRIPT)).toHaveLength(1)
  })

  it('a worker that breaks now and then is always replaced', () => {
    for (let count = 0; count < 20; count++) {
      mesher(0).fail('out of memory')
      vi.advanceTimersByTime(15_000)
    }
    expect(client.failure).toBeUndefined()
    expect(running(MESH_WORKER_SCRIPT)).toHaveLength(2)
  })

  it('stops everything', () => {
    client.setBlock(1, 2, 3, 4)
    client.destroy()
    vi.advanceTimersByTime(1000)
    expect(workers.every(worker => worker.terminated)).toBe(true)
    expect(shown()).toEqual([])
  })

  it('gives out the land chunk by chunk, and a new world worker keeps it on', () => {
    client.setLand(true)
    client.startWorld(options)
    expect(world().take('land')).toEqual([{ type: 'land', on: true }])
    const cells = Uint32Array.from({ length: 1024 }, (_, index) => index)
    const setup = mesher(0).take('setup').at(-1)!.setup
    mesher(0).receive({ type: 'land', world: client.options!.id, setup, chunks: Int32Array.of(5, -3, 6, -3), cells })
    mesher(0).receive({ type: 'land', world: client.options!.id, setup: setup - 1, chunks: Int32Array.of(8, 8), cells: cells.subarray(512) })
    mesher(0).receive({ type: 'land', world: client.options!.id - 1, setup, chunks: Int32Array.of(9, 9), cells: cells.subarray(512) })
    expect(land.map(([cx, cz, words]) => [cx, cz, words.length, words[0]])).toEqual([
      [5, -3, 512, 0],
      [6, -3, 512, 512]
    ])
    world().fail('gone')
    expect(world().take('land')).toEqual([{ type: 'land', on: true }])
  })

  it('has the land asked for again when a world starts: requests from before it got no answer', () => {
    client.setLand(true)
    client.requestLand(Int32Array.of(0, 0))
    landOutdated = 0
    client.startWorld(options)
    expect(landOutdated).toBe(1)
    world().fail('gone')
    expect(landOutdated).toBe(2)
  })
})
