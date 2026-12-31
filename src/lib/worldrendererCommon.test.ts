import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MinecraftData from 'minecraft-data'
import { Vec3 } from 'vec3'
import { proxy } from 'valtio'
import { defaultWorldRendererConfig, type WorldRendererConfig } from '../graphicsBackend/config'
import type { DisplayWorldOptions, GraphicsInitOptions } from '../graphicsBackend/types'
import type { MesherGeometryOutput } from '../mesher-shared/shared'
import { defaultPerformanceInstabilityFactors } from '../performanceMonitor'
import { getInitialPlayerState } from '../playerState/playerState'
import type { WorldViewRequest } from '../worldView/types'
import { MESH_WORKER_SCRIPT, WORLD_WORKER_SCRIPT, type PageToMesh, type PageToWorld } from '../world-mesher/messages'
import { FakeWorker } from '../world-mesher/testWorld'
import { WorldRendererCommon } from './worldrendererCommon'

vi.mock('./ui/newStats', () => ({
  addNewStat: vi.fn(() => ({ updateText: vi.fn(), setVisibility: vi.fn() })),
  updateStatText: vi.fn(),
  removeAllStats: vi.fn(),
  updatePanesVisibility: vi.fn(),
  MC_RENDERER_DEBUG_OVERLAY_CLASS: 'mc-renderer-debug-overlay'
}))

vi.mock('./utils/skins', () => ({ setSkinsConfig: vi.fn(), steveTexture: {}, stevePngUrl: '' }))

const VERSION = '1.21.1'
const STONE = MinecraftData(VERSION).blocksByName.stone!.defaultState!

class TestWorldRenderer extends WorldRendererCommon {
  /** What is on the screen: name of the mesh, or 'empty'. */
  readonly screen = new Map<string, string>()

  showSection(key: string, geometry: MesherGeometryOutput | undefined) {
    this.screen.set(key, geometry ? (geometry as any).name : 'empty')
  }

  changeBackgroundColor() {}
  changeCardinalLight() {}
  updateCamera() {}
  render() {}
  updateShowChunksBorder() {}
  readonly lookAround = (x: number, y: number, z: number) => this.keepBlocksAroundCamera({ x, y, z })
  updatePlayerEntity() {}
  worldStop() {}
}

let workers: FakeWorker[]
const running = (script: string) => workers.filter(worker => worker.script === script && !worker.terminated)
const world = () => running(WORLD_WORKER_SCRIPT)[0] as FakeWorker<PageToWorld>
const meshers = () => running(MESH_WORKER_SCRIPT) as Array<FakeWorker<PageToMesh>>
/** Kinds of messages the world worker got since the last call. */
const toldWorld = () =>
  world()
    .take()
    .map(({ type }) => type)

const settle = () => vi.advanceTimersByTimeAsync(20)

const HEIGHT = 32

class TestWorldView extends EventEmitter {
  reloadLoadedChunks = vi.fn(async () => {})
  handleRequest = async ({ type }: WorldViewRequest) => type === 'reloadLoadedChunks' && this.reloadLoadedChunks()
}

const createRenderer = (config: Partial<WorldRendererConfig> = {}) => {
  const worldView = new TestWorldView()
  const displayOptions = {
    version: VERSION,
    worldView: worldView as unknown as DisplayWorldOptions['worldView'],
    inWorldRenderingConfig: proxy({ ...defaultWorldRendererConfig, mesherWorkers: 2, enableClientLight: false, ...config }),
    playerStateReactive: getInitialPlayerState(),
    rendererState: proxy({
      world: {
        chunksLoaded: {} as Record<string, true>,
        heightmaps: {} as Record<string, Int16Array>,
        allChunksLoaded: false,
        mesherWork: false,
        viewDistanceLimit: 0,
        instabilityFactors: defaultPerformanceInstabilityFactors(),
        intersectMedia: null
      },
      renderer: '',
      graphicsLost: '',
      preventEscapeMenu: false,
      inVrSession: false
    }),
    nonReactiveState: {
      fps: 0,
      worstRenderTime: 0,
      avgRenderTime: 0,
      world: { chunksLoadedCount: 0, chunksTotalNumber: 0, chunksFullInfo: '', pacingInfo: '' },
      renderer: { timeline: { live: [], frozen: [], lastSecond: [] } }
    },
    resourcesManager: Object.assign(new EventEmitter(), {
      currentResources: { allReady: true, mcData: MinecraftData(VERSION), blocksAtlasJson: {}, blockstatesModels: {} }
    }) as unknown as DisplayWorldOptions['resourcesManager']
  } satisfies DisplayWorldOptions
  const initOptions: GraphicsInitOptions = {
    config: { sceneBackground: '#000' },
    rendererSpecificSettings: {},
    callbacks: { displayCriticalError: vi.fn(), setRendererSpecificSettings: vi.fn(), fireCustomEvent: vi.fn() }
  }
  const renderer = new TestWorldRenderer(displayOptions.resourcesManager, displayOptions, initOptions)
  return { renderer, worldView, config: displayOptions.inWorldRenderingConfig, player: displayOptions.playerStateReactive, state: displayOptions.rendererState }
}

const chunkAt = (x: number, z: number, worldConfig = { minY: 0, worldHeight: HEIGHT }) => ({ x, z, chunk: new Uint32Array(1), worldConfig })

/** With two chunks around the player, 32 blocks high. */
const createGame = async (config?: Partial<WorldRendererConfig>) => {
  const game = createRenderer(config)
  const { renderer, worldView } = game
  await renderer.init()
  worldView.emit('chunkPosUpdate', { pos: new Vec3(8, 20, 8) })
  worldView.emit('renderDistance', 4)
  worldView.emit('loadChunk', chunkAt(0, 0))
  worldView.emit('loadChunk', chunkAt(16, 0))
  world().take()
  for (const mesher of meshers()) mesher.take()

  let revision = 0
  const finish = (key: string, mesh?: string | 'failed') => {
    const [sx, sy, sz] = key.split(',').map(value => Number(value) / 16) as [number, number, number]
    const id = renderer.mesher.options!.id
    revision++
    if (mesh === undefined) {
      world().receive({ type: 'empty', world: id, sections: Int32Array.of(sx, sy, sz, revision, 0, 0) })
      return
    }
    const geometry = mesh === 'failed' ? undefined : { name: mesh }
    meshers()[0]!.receive({ type: 'geometry', world: id, sx, sy, sz, revision, group: 0, groupSize: 0, geometry, ms: 1 })
  }
  return { ...game, finish }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  workers = []
  vi.stubGlobal(
    'Worker',
    class extends FakeWorker {
      constructor(script: string) {
        super(script)
        workers.push(this)
      }
    }
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('events of the world', () => {
  it('wait in order until the workers are started', async () => {
    const { renderer, worldView } = createRenderer()
    worldView.emit('loadChunk', chunkAt(0, 0))
    worldView.emit('loadChunk', chunkAt(16, 0))
    worldView.emit('unloadChunk', { x: 0, z: 0 })
    worldView.emit('blockUpdate', { pos: new Vec3(17, 3, 4), stateId: STONE })
    expect(workers).toEqual([])
    expect(renderer.loadedChunks).toEqual({})

    await renderer.init()
    await settle()
    expect(renderer.loadedChunks).toEqual({ '16,0': true })
    expect(meshers().length).toBe(2)
    expect(toldWorld()).toEqual(['meshWorker', 'meshWorker', 'setup', 'world', 'column', 'column', 'unload', 'blocks'])
  })

  it('tell the workers where the camera is, when it is in another section or sees farther', async () => {
    const { worldView } = await createGame()
    const cameras = () =>
      world()
        .take('camera')
        .map(({ x, y, z, distance }) => [x, y, z, distance])
    worldView.emit('chunkPosUpdate', { pos: new Vec3(9, 21, 9) })
    expect(cameras()).toEqual([])
    worldView.emit('chunkPosUpdate', { pos: new Vec3(9, 33, 9) })
    worldView.emit('renderDistance', 6)
    expect(cameras()).toEqual([
      [9, 33, 9, 4],
      [9, 33, 9, 6]
    ])
  })
})

describe('a chunk', () => {
  it('is finished when all of its sections are on the screen', async () => {
    const { renderer, state, finish } = await createGame()
    const finished = vi.fn()
    renderer.renderUpdateEmitter.on('chunkFinished', finished)
    finish('0,0,0', 'hills')
    expect([renderer.finishedChunks, state.world.chunksLoaded]).toEqual([{}, {}])
    finish('0,16,0')
    expect([...renderer.screen]).toEqual([
      ['0,0,0', 'hills'],
      ['0,16,0', 'empty']
    ])
    expect(renderer.finishedChunks).toEqual({ '0,0': true })
    expect(state.world.chunksLoaded).toEqual({ '0,0': true })
    finish('0,16,0', 'a tower')
    expect(finished.mock.calls).toEqual([['0,0']])
  })

  it('does not wait for a section that could not be meshed, which keeps what it shows', async () => {
    const { renderer, finish } = await createGame()
    finish('0,0,0', 'hills')
    finish('0,0,0', 'failed')
    finish('0,16,0', 'failed')
    expect([...renderer.screen]).toEqual([['0,0,0', 'hills']])
    expect(renderer.finishedChunks).toEqual({ '0,0': true })
  })

  it('that was unloaded leaves nothing behind, also not when a mesh of it comes late', async () => {
    const { renderer, state, worldView, finish } = await createGame()
    finish('0,0,0', 'hills')
    finish('0,16,0')
    world().receive({ type: 'heightmap', world: renderer.mesher.options!.id, cx: 0, cz: 0, heightmap: new Int16Array(256) })
    expect(Object.keys(state.world.heightmaps)).toEqual(['0,0'])
    worldView.emit('unloadChunk', { x: 0, z: 0 })
    renderer.screen.clear()
    finish('0,0,0', 'late')
    world().receive({ type: 'heightmap', world: renderer.mesher.options!.id, cx: 0, cz: 0, heightmap: new Int16Array(256) })
    expect(renderer.screen.size).toBe(0)
    expect([renderer.loadedChunks, renderer.finishedChunks, renderer.finishedSections]).toEqual([{ '16,0': true }, {}, {}])
    expect([state.world.chunksLoaded, state.world.heightmaps]).toEqual([{}, {}])

    worldView.emit('loadChunk', chunkAt(0, 0))
    finish('0,0,0', 'again')
    finish('0,16,0')
    expect(renderer.finishedChunks).toEqual({ '0,0': true })
  })

  it('without data counts as finished at once', async () => {
    const { renderer, worldView } = await createGame()
    worldView.emit('markAsLoaded', { x: 32, z: 0 })
    expect(renderer.finishedChunks).toEqual({ '32,0': true })
  })

  it('is waited for by `waitForChunksToRender`, unless it is beyond the render distance', async () => {
    const { renderer, worldView, finish } = await createGame()
    worldView.emit('loadChunk', chunkAt(160, 0))
    const done = vi.fn()
    void renderer.waitForChunksToRender().then(done)
    for (const key of ['0,0,0', '0,16,0', '16,0,0']) finish(key)
    await settle()
    expect(done).not.toHaveBeenCalled()
    finish('16,16,0')
    await settle()
    expect(done).toHaveBeenCalled()
  })
})

describe('changed settings', () => {
  it('of the meshes go to the mesh workers together, the world stays', async () => {
    const { config, worldView } = await createGame()
    config.smoothLighting = !config.smoothLighting
    config.shadingTheme = 'vanilla'
    await settle()
    const setups = meshers().map(mesher => mesher.take('setup').map(({ config }) => [config.smoothLighting, config.shadingTheme]))
    expect(setups).toEqual(Array(2).fill([[config.smoothLighting, 'vanilla']]))
    expect(toldWorld()).toEqual(['setup'])
    expect(worldView.reloadLoadedChunks).not.toHaveBeenCalled()
  })

  it('of the number of workers only start or stop some', async () => {
    const { config, worldView } = await createGame()
    const [first] = meshers()
    config.mesherWorkers = 4
    await settle()
    expect(meshers().length).toBe(4)
    config.mesherWorkers = 1
    await settle()
    expect(meshers()).toEqual([first])
    expect(world().take('world')).toEqual([])
    expect(worldView.reloadLoadedChunks).not.toHaveBeenCalled()
  })

  it('of the light start the world anew with all chunks', async () => {
    const { renderer, player, config, worldView } = await createGame()
    player.lightingDisabled = true
    await settle()
    expect(
      world()
        .take('world')
        .map(({ options }) => options.light.hasSkyLight)
    ).toEqual([false])
    expect(worldView.reloadLoadedChunks).toHaveBeenCalledTimes(1)
    config.enableClientLight = true
    await settle()
    expect(
      world()
        .take('world')
        .map(({ options }) => !!options.light.tables)
    ).toEqual([true])
    expect(worldView.reloadLoadedChunks).toHaveBeenCalledTimes(2)
    // nothing that decides about light in this version
    config.trustColumnLight = true
    await settle()
    expect(world().take('world')).toEqual([])
    expect(renderer.getLightingDebugInfo(0, 0, 0).mode).toBe('client')
  })

  it('of the lowest height take what is below off the screen', async () => {
    const { renderer, config, finish } = await createGame()
    for (const key of ['0,0,0', '0,16,0']) finish(key, 'hills')
    config.clipWorldBelowY = 20
    await settle()
    expect([...renderer.screen]).toEqual([
      ['0,0,0', 'empty'],
      ['0,16,0', 'hills']
    ])
    expect(
      world()
        .take('world')
        .map(({ options }) => options.lowestSection)
    ).toEqual([1])
    // only what is still shown has to come
    finish('16,16,0')
    expect(renderer.finishedChunks['16,0']).toBe(true)
  })
})

describe('another world', () => {
  it('of another height is started with its first chunk', async () => {
    const { renderer, worldView, finish } = await createGame()
    for (const key of ['0,0,0', '0,16,0']) finish(key)
    for (const x of [0, 16]) worldView.emit('unloadChunk', { x, z: 0 })
    worldView.emit('onWorldSwitch')
    world().take()
    worldView.emit('loadChunk', chunkAt(0, 0, { minY: -64, worldHeight: 384 }))
    expect(
      world()
        .take('world')
        .map(({ options }) => [options.minY, options.height])
    ).toEqual([[-64, 384]])
    expect(worldView.reloadLoadedChunks).not.toHaveBeenCalled()
    for (let y = -64; y < 304; y += 16) finish(`0,${y},0`)
    expect(renderer.finishedChunks).toEqual({})
    finish('0,304,0')
    expect(renderer.finishedChunks).toEqual({ '0,0': true })

    // back in the low one, everything of the high one is gone
    worldView.emit('unloadChunk', { x: 0, z: 0 })
    expect(renderer.finishedSections).toEqual({})
  })

  it('of the same size and light is another one too, a respawn with the chunks still there is not', async () => {
    const { worldView } = await createGame()
    world().take()
    worldView.emit('onWorldSwitch')
    expect(toldWorld()).toEqual([])
    for (const x of [0, 16]) worldView.emit('unloadChunk', { x, z: 0 })
    worldView.emit('onWorldSwitch')
    expect(world().take('world')).toHaveLength(1)
  })

  it('has its own far chunks: those that come before its first real one are not for the last one', async () => {
    const { worldView } = await createGame()
    world().take()
    worldView.emit('farChunk', chunkAt(320, -16))
    worldView.emit('farChunk', chunkAt(336, 0, { minY: -64, worldHeight: 384 }))
    expect(
      world()
        .take('farColumn')
        .map(({ cx, cz }) => [cx, cz])
    ).toEqual([[20, -1]])
  })

  it('while chunks of the last one are still there loads those again', async () => {
    const { worldView } = await createGame()
    worldView.emit('loadChunk', chunkAt(32, 0, { minY: 0, worldHeight: 256 }))
    expect(worldView.reloadLoadedChunks).toHaveBeenCalledTimes(1)
  })

  it('is started again when its worker broke', async () => {
    const { worldView } = await createGame()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = world()
    broken.fail('out of memory')
    expect(broken.terminated).toBe(true)
    expect(toldWorld()).toEqual(['setup', 'camera', 'meshWorker', 'meshWorker', 'world'])
    expect(worldView.reloadLoadedChunks).toHaveBeenCalledTimes(1)
  })
})

describe('models a server chose for single blocks', () => {
  it('go to the workers with the chunk, or when it is there already', async () => {
    const { renderer, worldView } = await createGame()
    renderer.updateCustomBlock('32,0', '33,5,1', 'anvil')
    expect(toldWorld()).toEqual([])
    worldView.emit('loadChunk', chunkAt(32, 0))
    renderer.updateCustomBlock('32,0', '34,17,1', 'furnace')
    const [column, change] = world().take('column', 'customModels') as any[]
    expect(column.customModels).toEqual({ '33,5,1': 'anvil' })
    expect(change).toMatchObject({ cx: 2, cz: 0, sy: 1, models: { '33,5,1': 'anvil', '34,17,1': 'furnace' } })
    expect(await renderer.getBlockInfo({ x: 34, y: 17, z: 1 }, STONE)).toEqual({ customBlockName: 'furnace', modelInfo: undefined })
  })

  it('are forgotten in the next world', async () => {
    const { renderer, worldView } = await createGame()
    renderer.updateCustomBlock('0,0', '1,5,1', 'anvil')
    worldView.emit('onWorldSwitch')
    worldView.emit('loadChunk', chunkAt(0, 0))
    expect(
      world()
        .take('column')
        .map(({ customModels }) => customModels)
    ).toEqual([undefined])
  })
})

describe('what the page itself reads of the world', () => {
  const blocksWith = (state: number) => new Uint16Array(4096).fill(state)

  it('blocks stop the camera, but not as long as they are not known', async () => {
    const { renderer } = await createGame()
    const { id } = renderer.mesher.options!
    expect(renderer.isSolidForCamera(3, 3, 3)).toBe(false)
    await settle()
    expect(world().take('watch').at(-1)!.blocks).toEqual(['0,0,0'])
    world().receive({ type: 'section', world: id, section: '0,0,0', blocks: blocksWith(0) })
    expect(renderer.isSolidForCamera(3, 3, 3)).toBe(false)
    world().receive({ type: 'section', world: id, section: '0,0,0', blocks: blocksWith(STONE) })
    expect(renderer.isSolidForCamera(3, 3, 3)).toBe(true)
    // no chunk, and above the world
    expect(renderer.isSolidForCamera(100, 3, 3)).toBe(false)
    expect(renderer.isSolidForCamera(3, HEIGHT, 3)).toBe(false)
  })

  it('blocks around the camera are asked for before the third-person view needs them', async () => {
    const { renderer } = await createGame()
    renderer.lookAround(8, 24, 8)
    await settle()
    expect(world().take('watch').at(-1)!.blocks).toEqual(['0,1,0'])
    // 4 blocks before the next section, near the bottom of the world
    renderer.lookAround(12.5, 2, 8)
    await settle()
    expect(world().take('watch').at(-1)!.blocks).toEqual(['0,1,0', '0,0,0', '1,0,0'])
  })

  it('light around entities and for the debug screen', async () => {
    const { renderer } = await createGame()
    expect(renderer.lightAt(3, 3, 3)).toBeUndefined()
    expect(renderer.getLightingDebugInfo(3.5, 3.5, 3.5)).toMatchObject({
      mode: 'server',
      block: undefined,
      sky: undefined,
      clientEngineUnavailableReason: null
    })
    world().receive({ type: 'section', world: renderer.mesher.options!.id, section: '0,0,0', light: Uint8Array.of(0xc7) })
    expect(renderer.lightAt(3, 3, 3)).toBe(0xc7)
    expect(renderer.getLightingDebugInfo(3.5, 3.5, 3.5)).toMatchObject({ block: 7, sky: 12 })
    expect(renderer.lightAt(3, HEIGHT, 3)).toBe(0xf0)
    expect(renderer.lightAt(3, -1, 3)).toBe(0xf0)
  })
})

it('stops everything when it is destroyed', async () => {
  const { renderer, worldView, config } = await createGame()
  renderer.destroy()
  expect(workers.every(({ terminated }) => terminated)).toBe(true)
  const { length } = workers
  worldView.emit('loadChunk', chunkAt(32, 0))
  config.mesherWorkers = 5
  config.smoothLighting = !config.smoothLighting
  await settle()
  expect(workers.length).toBe(length)
  expect(renderer.loadedChunks).toEqual({})
  expect(vi.getTimerCount()).toBe(0)
})
