import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import MinecraftData from 'minecraft-data'
import blocksAtlasesJson from 'mc-assets/dist/blocksAtlases.json'
import blockStatesModels from 'mc-assets/dist/blockStatesModels.json'
import { defaultMesherConfig, type MesherGeometryOutput } from '../mesher-shared/shared'
import type { LandJob, MeshJob, WorldToPage } from './messages'
import { packColumn } from './packColumn'
import { SectionMesher } from './sectionMesher'
import { SectionResults } from './sectionResults'
import { FakePort, loadTestWasm, makeChunk, makeRandom, TEST_VERSION, testWorldOptions } from './testWorld'
import { WorldHost } from './worldHost'

let wasm: Awaited<ReturnType<typeof loadTestWasm>>
let mesher: SectionMesher
let states: Record<string, number>

beforeAll(async () => {
  wasm = await loadTestWasm()
  const mcData = MinecraftData(TEST_VERSION)
  Object.assign(globalThis, { mcData: { blocks: mcData.blocksArray } })
  mesher = new SectionMesher(wasm, {
    version: TEST_VERSION,
    blockstatesModels: blockStatesModels,
    blocksAtlas: blocksAtlasesJson as any,
    config: { ...defaultMesherConfig, version: TEST_VERSION }
  })
  states = Object.fromEntries(
    ['air', 'stone', 'torch', 'oak_leaves', 'glass', 'water', 'oak_stairs', 'glowstone'].map(name => [name, mcData.blocksByName[name]!.defaultState!])
  )
})

const HEIGHT = 48
type Blocks = Uint16Array
const cell = (x: number, y: number, z: number) => x + z * 16 + y * 256

const randomBlocks = (next: () => number): Blocks => {
  const kinds = Object.values(states)
  const ground = 6 + Math.floor(next() * 20)
  return Uint16Array.from({ length: HEIGHT * 256 }, (_, index) => {
    const y = index >> 8
    if (y < ground) return next() < 0.1 ? states.air! : states.stone!
    return y < ground + 4 && next() < 0.03 ? kinds[Math.floor(next() * kinds.length)]! : states.air!
  })
}

const pack = (blocks: Blocks) => {
  const cells = function* (): Generator<[number, number, number, number]> {
    for (const [index, state] of blocks.entries()) if (state) yield [index & 15, index >> 8, (index >> 4) & 15, state]
  }
  return packColumn(makeChunk(cells(), HEIGHT), 0, HEIGHT)
}

/** The page and some mesh workers around a host. The test decides when anybody works, so every order of events can happen. */
class Game {
  now = 0
  readonly ports: FakePort[] = []
  readonly shown = new Map<string, MesherGeometryOutput | 'empty'>()
  readonly loaded = new Set<string>()
  readonly frames: string[][] = []
  readonly news: WorldToPage[] = []
  readonly results = new SectionResults({
    isLoaded: (sx, sz) => this.loaded.has(`${sx},${sz}`),
    show: results => {
      this.frames.push(results.map(({ sx, sy, sz }) => `${sx},${sy},${sz}`))
      for (const { sx, sy, sz, geometry } of results) this.shown.set(`${sx},${sy},${sz}`, (geometry as MesherGeometryOutput | undefined) ?? 'empty')
    }
  })
  readonly host = new WorldHost(
    wasm,
    message => {
      this.news.push(message)
      if (message.type !== 'empty') return
      for (let index = 0; index < message.sections.length; index += 6) {
        const [sx, sy, sz, revision, group, groupSize] = message.sections.subarray(index, index + 6) as any
        this.results.add({ sx, sy, sz, revision, group, groupSize })
      }
    },
    () => this.now
  )

  constructor(workers = 2) {
    this.host.handle({ type: 'world', options: testWorldOptions(1, HEIGHT) })
    this.host.handle({ type: 'setup', setup: 1 })
    this.host.handle({ type: 'camera', x: 0, y: 20, z: 0, distance: 10 })
    for (let index = 0; index < workers; index++) this.addWorker(index)
  }

  addWorker(index: number) {
    this.ports[index] = new FakePort()
    this.host.handle({ type: 'meshWorker', index, port: this.ports[index] as unknown as MessagePort })
    this.ports[index]!.receive({ type: 'ready', setup: 1 })
  }

  /** Time only passes when the test says so, for the host and for the timers of the page. */
  wait(ms: number) {
    this.now += ms
    vi.advanceTimersByTime(ms)
  }

  load(cx: number, cz: number, blocks: Blocks) {
    this.loaded.add(`${cx},${cz}`)
    this.host.handle({ type: 'column', cx, cz, words: pack(blocks) })
  }

  unload(cx: number, cz: number) {
    this.loaded.delete(`${cx},${cz}`)
    this.results.forgetColumn(cx, cz, 0, HEIGHT / 16 - 1)
    for (const key of this.shown.keys()) if (key.startsWith(`${cx},`) && key.endsWith(`,${cz}`)) this.shown.delete(key)
    this.host.handle({ type: 'unload', cx, cz })
  }

  /** The worker does the oldest of its jobs. */
  mesh(index: number): MeshJob | undefined {
    const port = this.ports[index]!
    const job = port.sent.shift() as MeshJob | undefined
    if (!job) return undefined
    const { sx, sy, sz, revision } = job.snapshot
    this.results.add({ sx, sy, sz, revision, group: job.group, groupSize: job.groupSize, geometry: mesher.mesh(job.snapshot, job.customModels) })
    port.receive({ type: 'done', sx, sy, sz })
    return job
  }

  finish() {
    for (let rounds = 0; rounds < 100_000; rounds++) {
      const wait = this.host.run(1000)
      const jobs = this.ports.map((_, index) => this.mesh(index)).filter(Boolean)
      if (jobs.length > 0) continue
      if (wait === undefined) {
        // what still waits for sections of its group that were lost
        vi.runAllTimers()
        return
      }
      this.wait(wait)
    }
    throw new Error('the work never ends')
  }
}

const summary = (geometry: MesherGeometryOutput | 'empty') => {
  // no triangles: the same on the screen, whether it was meshed or not
  if (geometry === 'empty' || (geometry.indices.length === 0 && !geometry.blend)) return 'nothing'
  const { positions, colors, skyLights, blockLights, uvs, indices, blend, visibilitySet } = geometry
  return JSON.stringify([positions, colors, skyLights, blockLights, uvs, indices, blend ?? {}].map(part => Object.values(part)).concat([[visibilitySet]]))
}

describe('WorldHost', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('tells the page when all work is done, however short the last piece was', () => {
    const game = new Game()
    game.load(0, 0, randomBlocks(makeRandom(1)))
    game.finish()
    game.host.handle({ type: 'blocks', blocks: Int32Array.of(3, 5, 3, states.stone!) })
    game.finish()
    const stats = game.news.flatMap(message => (message.type === 'stats' ? [message.stats] : []))
    expect(stats.at(-1)).toMatchObject({ columns: 1, waiting: 0, running: 0 })
    expect(stats.at(-1)).toEqual(game.host.stats())
    // and nothing to do means nothing to say
    game.news.length = 0
    game.now += 5000
    game.finish()
    expect(game.news).toEqual([])
  })

  it.each([1, 2, 3, 4, 5, 6])('in the end the screen shows what the final world gives when it is loaded at once, seed %i', seed => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const next = makeRandom(seed * 77)
    const pick = (below: number) => Math.floor(next() * below)
    const game = new Game()
    const world = new Map<string, Blocks>()
    for (let step = 0; step < 220; step++) {
      game.wait(pick(60))
      const [cx, cz] = [pick(3), pick(3)]
      const key = `${cx},${cz}`
      const action = pick(12)
      if (action <= 1) {
        const blocks = randomBlocks(next)
        world.set(key, blocks)
        game.load(cx, cz, blocks.slice())
      } else if (action === 2) {
        world.delete(key)
        game.unload(cx, cz)
      } else if (action <= 5) {
        const list: number[] = []
        for (let count = 0; count <= pick(4); count++) {
          const [x, y, z] = [pick(16), pick(HEIGHT), pick(16)]
          const state = Object.values(states)[pick(Object.keys(states).length)]!
          if (world.has(key)) world.get(key)![cell(x, y, z)] = state
          list.push(cx * 16 + x, y, cz * 16 + z, state)
        }
        game.host.handle({ type: 'blocks', blocks: Int32Array.from(list) })
      } else if (action === 6) {
        // a worker is replaced, its jobs are lost
        const index = pick(2)
        game.host.handle({ type: 'meshWorkerGone', index })
        game.addWorker(index)
      } else if (action <= 9) {
        game.host.run(pick(3))
      } else {
        for (let count = 0; count < 3; count++) game.mesh(pick(2))
      }
    }
    // Chunks keep the light they got from a neighbour that was unloaded until it is there again.
    for (let index = 0; index < 9; index++) {
      const [cx, cz] = [index % 3, Math.floor(index / 3)]
      if (world.has(`${cx},${cz}`)) continue
      const blocks = randomBlocks(next)
      world.set(`${cx},${cz}`, blocks)
      game.load(cx, cz, blocks.slice())
    }
    game.finish()
    // only groups that lost sections with a worker have to give up
    for (const [text] of warn.mock.calls) expect(text).toContain('sections of a block change')

    const fresh = new Game(1)
    for (const [key, blocks] of world) {
      const [cx, cz] = key.split(',').map(Number) as [number, number]
      fresh.load(cx, cz, blocks)
    }
    fresh.finish()
    expect(game.shown.size).toBe(world.size * (HEIGHT / 16))
    expect(fresh.shown.size).toBe(game.shown.size)
    let drawn = 0
    for (const [key, geometry] of fresh.shown) {
      const expected = summary(geometry)
      if (expected !== 'nothing') drawn++
      // not toBe: the texts are huge
      expect(summary(game.shown.get(key)!) === expected, `section ${key}`).toBe(true)
    }
    expect(drawn).toBeGreaterThan(0)
  })

  const flat = () => Uint16Array.from({ length: HEIGHT * 256 }, (_, index) => (index < 16 * 256 ? states.stone! : 0))

  const loadedGame = () => {
    const game = new Game()
    for (const cx of [-1, 0, 1, 2]) for (const cz of [-1, 0, 1, 2]) game.load(cx, cz, flat())
    game.finish()
    game.frames.length = 0
    game.news.length = 0
    return game
  }

  it('shows all sections of a broken block in one frame, before chunks that are loading', () => {
    const game = loadedGame()
    game.load(5, 5, flat())
    game.host.handle({ type: 'blocks', blocks: Int32Array.from([15, 15, 15, 0]) })
    game.finish()
    const [first] = game.frames
    expect(first).toEqual(expect.arrayContaining(['0,0,0', '1,0,0', '0,0,1', '1,0,1']))
    expect(
      game.frames
        .slice(1)
        .flat()
        .filter(key => first!.includes(key))
    ).toEqual([])
  })

  it('a block that is set to what it is already changes nothing', () => {
    const game = loadedGame()
    game.host.handle({ type: 'blocks', blocks: Int32Array.from([3, 3, 3, states.stone!]) })
    game.finish()
    expect(game.frames).toEqual([])
  })

  it('waits with the jobs until the workers have the new models, then meshes everything again', () => {
    const game = loadedGame()
    game.host.handle({ type: 'setup', setup: 2 })
    game.host.run(1000)
    expect(game.ports.flatMap(port => port.sent)).toEqual([])
    for (const port of game.ports) port.receive({ type: 'ready', setup: 2 })
    game.finish()
    expect(new Set(game.frames.flat()).size).toBe(16 * 3)
  })

  it('keeps only two jobs at a worker', () => {
    const game = new Game()
    for (const cx of [0, 1, 2]) for (const cz of [0, 1, 2]) game.load(cx, cz, flat())
    game.wait(1000)
    game.host.run(1000)
    expect(game.ports.map(port => port.sent.length)).toEqual([2, 2])
  })

  it('sends light and blocks of watched sections at the start, and again when they change', () => {
    const game = loadedGame()
    game.host.handle({ type: 'watch', light: ['0,1,0', '9,1,9'], blocks: ['0,0,0'] })
    game.host.run(10)
    const sections = () => game.news.splice(0).filter(message => message.type === 'section')
    const first = sections()
    expect(first.map(message => message.section)).toEqual(['0,1,0', '0,0,0'])
    expect([...first[0]!.light!]).toEqual([0xf0]) // open sky
    expect(first[1]!.blocks![cell(5, 5, 5)]).toBe(states.stone)
    game.host.run(10)
    expect(sections()).toEqual([])
    game.host.handle({ type: 'blocks', blocks: Int32Array.from([5, 16, 5, states.glowstone!]) })
    game.host.run(10)
    const [light] = sections()
    expect(light!.light![cell(6, 0, 5)]! & 15).toBe(14)
  })

  it('sends heightmaps of new and changed chunks', () => {
    const game = loadedGame()
    const heightmaps = () => game.news.splice(0).filter(message => message.type === 'heightmap')
    game.host.handle({ type: 'blocks', blocks: Int32Array.from([17, 40, 3, states.glass!, 18, 41, 3, states.air!]) })
    game.host.run(10)
    const [heightmap, ...others] = heightmaps()
    expect(others).toEqual([])
    expect([heightmap!.cx, heightmap!.cz, heightmap!.heightmap[1 + 3 * 16], heightmap!.heightmap[2 + 3 * 16]]).toEqual([1, 0, 40, 15])
  })

  it('gives custom models only to jobs in their chunk and meshes their section again', () => {
    const game = loadedGame()
    game.host.handle({ type: 'customModels', cx: 0, cz: 0, sy: 0, models: { '1,15,1': 'gold_block' } })
    game.host.run(10)
    const jobs = game.ports.flatMap(port => port.sent) as MeshJob[]
    expect(jobs.map(job => [job.snapshot.sx, job.snapshot.sy, job.snapshot.sz, job.customModels])).toEqual([[0, 0, 0, { '1,15,1': 'gold_block' }]])
    game.finish()
    game.host.handle({ type: 'blocks', blocks: Int32Array.from([40, 3, 40, 0]) })
    game.host.run(10)
    expect((game.ports.flatMap(port => port.sent) as MeshJob[])[0]!.customModels).toBeUndefined()
  })

  it('a new world starts empty, with the camera where it was', () => {
    const game = loadedGame()
    game.host.handle({ type: 'world', options: testWorldOptions(2, HEIGHT) })
    expect(game.host.stats().columns).toBe(0)
    game.loaded.clear()
    game.load(0, 0, flat())
    game.load(30, 0, flat()) // out of reach of the camera
    game.now += 5000
    game.host.run(1000)
    const jobs = game.ports.flatMap(port => port.sent) as MeshJob[]
    expect(jobs.map(job => job.world)).toEqual(jobs.map(() => 2))
    expect(new Set(jobs.map(job => job.snapshot.sx))).toEqual(new Set([0]))
  })

  it('a broken chunk is an error for the page and does not stop the rest', () => {
    const game = loadedGame()
    expect(() => game.host.handle({ type: 'column', cx: 7, cz: 7, words: new Uint32Array(3) })).toThrow('column 7,7')
    game.host.handle({ type: 'blocks', blocks: Int32Array.from([3, 3, 3, 0]) })
    game.finish()
    expect(game.frames.flat()).toContain('0,0,0')
  })
})

describe('land beyond the render distance', () => {
  const ground = () => Uint16Array.from({ length: HEIGHT * 256 }, (_, index) => (index < 256 ? states.stone! : states.air!))
  const landOf = (port: FakePort) => port.sent.filter(message => message.type === 'land') as LandJob[]
  /** Runs the host without doing any job. */
  const run = (game: Game) => {
    game.now += 5000
    while (game.host.run(1000) === 0);
  }
  /** The workers answer until nothing comes any more. Returns the chunks that came. */
  const receive = (game: Game) => {
    const chunks: string[] = []
    for (;;) {
      run(game)
      const jobs = game.ports.flatMap(landOf)
      if (jobs.length === 0) return chunks.sort()
      for (const { chunks: some } of jobs) for (let at = 0; at < some.length; at += 2) chunks.push(`${some[at]},${some[at + 1]}`)
      answer(game)
    }
  }
  const answer = (game: Game) => {
    for (const port of game.ports) {
      port.sent = []
      port.receive({ type: 'landDone' })
    }
  }
  const unknown = (game: Game) => game.news.filter(message => message.type === 'landUnknown').map(({ chunks }) => [...chunks])
  const makeGame = () => {
    const game = new Game(2)
    game.host.handle({ type: 'land', on: true })
    for (let cx = 0; cx < 3; cx++) game.load(cx, 0, ground())
    run(game)
    return game
  }

  it('is given to one worker at a time, and sent again when that worker is lost', () => {
    const game = makeGame()
    const [first, second] = game.ports as [FakePort, FakePort]
    expect([...landOf(first), ...landOf(second)]).toHaveLength(1)
    const [busy, idle, index] = landOf(first).length > 0 ? [first, second, 0] : [second, first, 1]
    const [job] = landOf(busy) as [LandJob]
    expect([job.states[0], job.tops[0], job.light[0]]).toEqual([states.stone, 1, 0xf0])

    game.load(5, 0, ground())
    run(game)
    expect(landOf(idle)).toEqual([])
    game.host.handle({ type: 'meshWorkerGone', index })
    run(game)
    expect([...landOf(idle)[0]!.chunks].filter((_, at) => at % 2 === 0).sort()).toEqual([0, 1, 2, 5])
  })

  it('is kept when the chunk is unloaded, and comes when the page asks', () => {
    const game = makeGame()
    expect(receive(game)).toEqual(['0,0', '1,0', '2,0'])
    game.unload(1, 0)
    expect(receive(game)).toEqual([])
    game.host.handle({ type: 'landWanted', chunks: Int32Array.of(1, 0, 7, 7) })
    expect(receive(game)).toEqual(['1,0'])
    expect(unknown(game)).toEqual([[7, 7]])
  })

  it('also comes from chunks beyond the render distance, which are not loaded for it', () => {
    const game = makeGame()
    receive(game)
    const { columns } = game.host.stats()
    const far = (cx: number) => game.host.handle({ type: 'farColumn', cx, cz: 4, words: pack(ground()) })
    far(20)
    far(21)
    expect(receive(game)).toEqual(['20,4', '21,4'])
    expect(game.host.stats()).toMatchObject({ columns, landChunks: 5, waiting: 0 })
    game.host.handle({ type: 'land', on: false })
    far(22)
    expect(receive(game)).toEqual([])
  })

  it('comes from the world generator where nobody was yet, and what was loaded stays as it is', () => {
    const game = makeGame()
    const id = 1
    receive(game)
    const generated = (...chunks: number[]) => {
      const count = chunks.length / 2
      // every chunk has its own height
      const tops = Int16Array.from({ length: count * 256 }, (_, column) => chunks[(column >> 8) * 2]! * 10)
      // leaves over the second column
      const crownTops = Int16Array.from(tops, (top, column) => (column % 256 === 1 ? top + 6 : -32_768))
      return {
        chunks: Int32Array.from(chunks),
        states: new Uint16Array(count * 256).fill(states.stone!),
        biomes: new Uint16Array(count * 256),
        tops,
        crownStates: new Uint16Array(count * 256).fill(states.leaves ?? 7),
        crownTops,
        crownLows: crownTops.map(top => top - 3)
      }
    }
    game.load(6, 0, ground())
    run(game)
    const [seen] = game.ports.flatMap(landOf)
    expect([...seen!.chunks]).toEqual([6, 0])
    game.host.handle({ type: 'generatedLand', world: id, land: generated(7, 0, 6, 0, 8, 0) })
    game.host.handle({ type: 'generatedLand', world: id, land: generated(1, 0) })
    game.host.handle({ type: 'generatedLand', world: id - 1, land: generated(9, 0) })
    answer(game)
    run(game)
    const [land] = game.ports.flatMap(landOf)
    expect([...land!.chunks]).toEqual([7, 0, 8, 0])
    expect([land!.tops[0], land!.tops[256], land!.states.length]).toEqual([70, 80, 512])
    expect([land!.crownTops[0], land!.crownTops[1], land!.crownTops[257], land!.crownLows[257]]).toEqual([-32_768, 76, 86, 83])
    // darker below the leaves
    expect([land!.light[0], land!.light[1], land!.crownLight[1]]).toEqual([0xf0, 0xc0, 0xf0])
    answer(game)
    expect(receive(game)).toEqual([])
  })

  it('waits for workers with the newest setup, and there is none when it is off', () => {
    const game = makeGame()
    receive(game)
    game.host.handle({ type: 'setup', setup: 2 })
    game.host.handle({ type: 'landWanted', chunks: Int32Array.of(0, 0, 1, 0, 2, 0) })
    run(game)
    expect(game.ports.flatMap(landOf)).toEqual([])
    game.ports[1]!.receive({ type: 'ready', setup: 2 })
    expect(receive(game)).toEqual(['0,0', '1,0', '2,0'])
    game.host.handle({ type: 'land', on: false })
    game.host.handle({ type: 'landWanted', chunks: Int32Array.of(1, 0) })
    game.load(4, 0, ground())
    expect(receive(game)).toEqual([])
    expect(game.host.stats().landChunks).toBe(0)
  })
})
