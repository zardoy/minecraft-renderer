import { describe, expect, test, vi } from 'vitest'
import { Vec3 } from 'vec3'
import { defaultWorldRendererConfig } from '../../graphicsBackend/config'
import { ClientLightCoordinator, type ClientLightHost } from './clientLightCoordinator'

function createHost(overrides: Partial<ClientLightHost> = {}) {
  const dispatched: Array<{ pos: Vec3; value: boolean; useChangeWorker: boolean }> = []
  const host: ClientLightHost = {
    version: '1.17.1',
    workers: [],
    rendererLightCache: {} as ClientLightHost['rendererLightCache'],
    worldRendererConfig: { ...defaultWorldRendererConfig },
    worldSizeParams: { minY: 0, worldHeight: 256 },
    playerStateReactive: {} as ClientLightHost['playerStateReactive'],
    sectionsWaiting: new Map(),
    loadedChunks: {},
    sectionDirtyLightMeta: new Map(),
    getSectionHeight: () => 16,
    getWorkerNumber: () => 0,
    setSectionDirty: vi.fn(),
    dispatchDirtyImmediate: (pos, value, useChangeWorker) => dispatched.push({ pos, value, useChangeWorker }),
    createLightOwnerWorker: vi.fn(),
    ...overrides
  }
  return { host, dispatched, coordinator: new ClientLightCoordinator(host) }
}

describe('ClientLightCoordinator', () => {
  test('stays inert and accepts geometry while the owner is disabled', () => {
    const { coordinator } = createHost({ worldRendererConfig: { ...defaultWorldRendererConfig, enableClientLight: false } })
    coordinator.maybeSpawn()
    expect(coordinator.isSessionLive()).toBe(false)
    expect(coordinator.hasOwner()).toBe(false)
    expect(coordinator.evaluateOwnerGeometry({ type: 'geometry', key: '0,64,0' })).toEqual({ accepted: true, keepCovering: false })
  })

  test('explains why the owner did not start when the version gate refuses it', () => {
    const { coordinator } = createHost({ version: '1.16.5', worldRendererConfig: { ...defaultWorldRendererConfig, enableClientLight: true } })
    coordinator.maybeSpawn()
    expect(coordinator.isSessionLive()).toBe(false)
    expect(coordinator.getFailureReason()).toContain('1.17 or newer')
  })

  test('a block change bumps the touched section and an edge neighbour, and tracks the edit', () => {
    const { coordinator } = createHost()
    coordinator.noteBlockChange(new Vec3(0, 64, 5), 1, true)
    expect(coordinator.topologyRevisionBySection.has('0,64,0')).toBe(true)
    expect(coordinator.topologyRevisionBySection.has('-16,64,0')).toBe(true)
    expect(coordinator.topologyRevisionBySection.has('16,64,0')).toBe(false)
    expect(coordinator.interactiveSections.has('0,64,0')).toBe(true)
    // neighbours of an interactive section count as interactive work too
    expect(coordinator.sectionTouchesInteractiveWork('16,64,0')).toBe(true)
    expect(coordinator.sectionTouchesInteractiveWork('48,64,0')).toBe(false)
  })

  test('neighbour topology is not bumped when neighbour updates are off', () => {
    const { coordinator } = createHost()
    coordinator.noteBlockChange(new Vec3(0, 64, 5), 1, false)
    expect([...coordinator.topologyRevisionBySection.keys()]).toEqual(['0,64,0'])
  })

  test('removing a column bumps its incarnation and forgets only that column', () => {
    const { coordinator } = createHost()
    coordinator.topologyRevisionBySection.set('0,64,0', 3)
    coordinator.topologyRevisionBySection.set('16,64,0', 3)
    coordinator.pendingCoveringBySection.set('0,32,0', { requiredVersion: 1, worldGeneration: 1 })
    coordinator.pendingTopologyBySection.set('0,32,0', 2)
    coordinator.rejectedFinishedBySection.set('0,32,0', 1)
    const before = coordinator.columnIncarnationFor('0,0')

    coordinator.onColumnRemoved(0, 0)

    expect(coordinator.columnIncarnationFor('0,0')).toBe(before + 1)
    expect(coordinator.columnIncarnationFor('16,0')).toBe(1)
    expect([...coordinator.topologyRevisionBySection.keys()]).toEqual(['16,64,0'])
    expect(coordinator.pendingCoveringBySection.size).toBe(0)
    expect(coordinator.pendingTopologyBySection.size).toBe(0)
    expect(coordinator.rejectedFinishedBySection.size).toBe(0)
  })

  test('rejected finishes are consumed one by one', () => {
    const { coordinator } = createHost()
    coordinator.noteRejectedOwnerGeometry('0,64,0', undefined, { expectLaterFinished: true })
    coordinator.noteRejectedOwnerGeometry('0,64,0', undefined, { expectLaterFinished: true })
    expect(coordinator.consumeRejectedFinish('0,64,0')).toBe(true)
    expect(coordinator.consumeRejectedFinish('0,64,0')).toBe(true)
    expect(coordinator.consumeRejectedFinish('0,64,0')).toBe(false)
  })

  test('dirty stamps carry no owner versions while the owner is off, and urgency is restored', () => {
    const { coordinator } = createHost()
    const { lightMeta, ownerVersions, traceIds } = coordinator.describeDirty(new Vec3(0, 64, 0), '0,64,0')
    expect(lightMeta).toBeUndefined()
    expect(ownerVersions).toEqual({})
    expect(traceIds).toBeUndefined()

    coordinator.nextDirtyUrgent = true
    coordinator.withDirtyUrgency(false, () => expect(coordinator.nextDirtyUrgent).toBe(false))
    expect(coordinator.nextDirtyUrgent).toBe(true)
  })
})

describe('ClientLightCoordinator: stale light must not leave a hole', () => {
  const key = '-912,64,176'
  const required = { requiredVersion: 48, worldGeneration: 1 }
  const mesh = (overrides: Record<string, unknown> = {}) =>
    ({
      type: 'geometry',
      key,
      worldGeneration: 1,
      lightPublicationVersion: 38,
      sessionEpoch: 1,
      columnIncarnation: 1,
      meshMode: 'owner',
      ...overrides
    }) as unknown as Parameters<ClientLightCoordinator['rejectStaleOwnerGeometry']>[0]
  const createLiveCoordinator = () => {
    const waiting = new Map<string, number>()
    const dispatchedKeys: string[] = []
    const made = createHost({
      sectionsWaiting: waiting,
      loadedChunks: { '-912,176': true },
      dispatchDirtyImmediate: pos => {
        dispatchedKeys.push(`${pos.x},${pos.y},${pos.z}`)
        waiting.set(key, (waiting.get(key) ?? 0) + 1)
      }
    })
    made.coordinator.session = {
      isReady: true,
      gate: { acceptedGeneration: 1, lastVersion: 60 },
      requiredLightForSection: () => ({ ...required }),
      onUnload: vi.fn(),
      onGeometryReload: vi.fn()
    } as unknown as NonNullable<ClientLightCoordinator['session']>
    return { ...made, waiting, dispatchedKeys }
  }

  test('the first stale mesh of a section is dropped, the second one is shown (a late replacement was the hole in loaded chunks)', () => {
    const { coordinator } = createLiveCoordinator()
    const first = mesh()
    expect(coordinator.rejectStaleOwnerGeometry(first)).toBe(true)
    const second = mesh()
    expect(coordinator.rejectStaleOwnerGeometry(second)).toBe(false)
    // later checks of the same message (the three.js side asks again) must agree with the decision
    expect(coordinator.evaluateOwnerGeometry(second)).toEqual({ accepted: true, keepCovering: true })
    // the one dropped earlier is still dropped
    expect(coordinator.evaluateOwnerGeometry(first).accepted).toBe(false)
  })

  test('a shown stale mesh keeps the covering remesh coming, and later stale meshes are shown too', () => {
    const { coordinator, dispatchedKeys } = createLiveCoordinator()
    coordinator.rejectStaleOwnerGeometry(mesh())
    coordinator.rejectStaleOwnerGeometry(mesh())
    expect(dispatchedKeys.length).toBeGreaterThan(0)
    expect(coordinator.rejectStaleOwnerGeometry(mesh())).toBe(false)
  })

  test('a mesh with fresh enough light resets the count', () => {
    const { coordinator } = createLiveCoordinator()
    coordinator.rejectStaleOwnerGeometry(mesh())
    expect(coordinator.rejectStaleOwnerGeometry(mesh({ lightPublicationVersion: 48 }))).toBe(false)
    expect(coordinator.droppedStaleMeshesBySection.has(key)).toBe(false)
    // the next stale one is dropped again
    expect(coordinator.rejectStaleOwnerGeometry(mesh())).toBe(true)
  })

  test.each([
    ['another session', { sessionEpoch: 2 }],
    ['an unloaded column incarnation', { columnIncarnation: 5 }],
    ['an older world generation', { worldGeneration: 0 }],
    ['a mesher error', { hadErrors: true }]
  ])('a mesh refused for %s is never shown, however often it comes', (_name, overrides) => {
    const { coordinator } = createLiveCoordinator()
    for (let i = 0; i < 4; i++) expect(coordinator.rejectStaleOwnerGeometry(mesh(overrides))).toBe(true)
  })

  test('a section whose last mesh was dropped does not finish: it asks for the covering remesh again', () => {
    const { coordinator, waiting, dispatchedKeys } = createLiveCoordinator()
    coordinator.rejectStaleOwnerGeometry(mesh())
    // the reply to the rejected mesh was consumed; a leftover reply of an earlier request now brings the count to zero
    expect(waiting.get(key)).toBeUndefined()
    expect(coordinator.holdFinishForStaleMesh(key)).toBe(true)
    expect(waiting.get(key)).toBe(1)
    expect(dispatchedKeys).toEqual([key])
  })

  test('a section finishes normally once a mesh was shown, and when nothing was dropped', () => {
    const { coordinator, waiting } = createLiveCoordinator()
    expect(coordinator.holdFinishForStaleMesh(key)).toBe(false)
    coordinator.rejectStaleOwnerGeometry(mesh())
    coordinator.rejectStaleOwnerGeometry(mesh())
    waiting.clear()
    expect(coordinator.holdFinishForStaleMesh(key)).toBe(false)
  })

  test('removing a column forgets its dropped stale meshes', () => {
    const { coordinator } = createLiveCoordinator()
    coordinator.rejectStaleOwnerGeometry(mesh())
    coordinator.onColumnRemoved(-912, 176)
    expect(coordinator.droppedStaleMeshesBySection.size).toBe(0)
    expect(coordinator.unshownStaleSections.size).toBe(0)
  })
})

describe('ClientLightCoordinator: a mesh the mesher made on its own', () => {
  const key = '-640,64,-464'
  const required = { requiredVersion: 177, worldGeneration: 129 }
  const meshWithoutRequest = () =>
    ({
      type: 'geometry',
      key,
      worldGeneration: 0,
      lightPublicationVersion: 229,
      topologyRevision: 0,
      sessionEpoch: 1,
      columnIncarnation: 1,
      meshMode: 'owner'
    }) as unknown as Parameters<ClientLightCoordinator['rejectStaleOwnerGeometry']>[0]

  test('a mesh of an older world generation is dropped and its reply asks for the covering mesh even with nothing outstanding', () => {
    const waiting = new Map<string, number>()
    const dispatchedKeys: string[] = []
    const { coordinator } = createHost({
      sectionsWaiting: waiting,
      loadedChunks: { '-640,-464': true },
      dispatchDirtyImmediate: pos => dispatchedKeys.push(`${pos.x},${pos.y},${pos.z}`)
    })
    coordinator.session = {
      isReady: true,
      gate: { acceptedGeneration: 129, lastVersion: 400 },
      requiredLightForSection: () => ({ ...required })
    } as unknown as NonNullable<ClientLightCoordinator['session']>

    // the worker meshed on its own: no dirty request of ours, so nothing is waiting
    expect(coordinator.rejectStaleOwnerGeometry(meshWithoutRequest())).toBe(true)
    expect(waiting.has(key)).toBe(false)
    // its sectionFinished is consumed as the answer to the dropped mesh ...
    expect(coordinator.consumeRejectedFinish(key)).toBe(true)
    // ... and the renderer then asks for the covering mesh (it used to return before doing so, leaving a hole)
    coordinator.maybeDispatchCoveringRemesh(key)
    expect(dispatchedKeys).toEqual([key])
  })
})
