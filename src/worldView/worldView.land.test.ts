import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LandChunks } from '../world-mesher/messages'
import type { GeneratedLandData } from './types'
import { WorldView } from './worldView'

const landOf = (chunks: Int32Array): LandChunks => {
  const columns = (chunks.length / 2) * 256
  const heights = () => new Int16Array(columns)
  const ids = () => new Uint16Array(columns)
  return { chunks, states: ids(), biomes: ids(), tops: heights(), crownStates: ids(), crownTops: heights(), crownLows: heights() }
}

describe('land that nobody has loaded yet', () => {
  let view: WorldView
  let answers: GeneratedLandData[]

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    view = new WorldView({ getColumnAt: () => null, setBlockStateId: () => {} }, 4)
    answers = []
    view.on('generatedLand', data => answers.push(data))
  })
  afterEach(() => vi.restoreAllMocks())

  const ask = async (...chunks: number[]) => view.handleRequest({ type: 'land', chunks: Int32Array.from(chunks) })

  it('comes from the generator, and every request is answered', async () => {
    view.landGenerator = async chunks => {
      if (chunks[0] === 5) throw new Error('no such place')
      return landOf(chunks)
    }
    await Promise.all([ask(1, 1, 2, 1), ask(5, 5), ask(3, 3)])
    expect(answers.map(({ requested, land }) => [requested, land && [...land.chunks]])).toEqual([
      [2, [1, 1, 2, 1]],
      [1, undefined],
      [1, [3, 3]]
    ])
  })

  it('is missing without a generator', async () => {
    await ask(1, 1)
    expect(answers).toEqual([{ requested: 1, land: undefined }])
  })

  it('does not come any more when the world is another one', async () => {
    view.landGenerator = async chunks => {
      if (chunks[0] === 1) view.emit('onWorldSwitch') // while the generator works
      return landOf(chunks)
    }
    await ask(1, 1)
    await ask(2, 2)
    expect(answers.map(({ land }) => [...land!.chunks])).toEqual([[2, 2]])
  })

  it('is what the server sent where it did, now or later', async () => {
    vi.useFakeTimers()
    const air = { sections: [], minY: 0, worldHeight: 0, biomes: [] }
    // the server sends one ring more than the view distance of 4, and one chunk that cannot be read
    const sent = new Map<string, unknown>([
      ['80,0', air],
      ['0,-80', air],
      [
        '96,0',
        {
          sections: [],
          get worldHeight() {
            throw new Error('broken')
          }
        }
      ]
    ])
    view = new WorldView({ getColumnAt: ({ x, z }) => sent.get(`${x},${z}`) ?? null, setBlockStateId: () => {} }, 4)
    const asked: number[][] = []
    view.landGenerator = async chunks => void asked.push([...chunks])
    const far: string[] = []
    view.on('farChunk', ({ x, z }) => far.push(`${x},${z}`))
    view.on('generatedLand', data => answers.push(data))
    const arrive = async (key: string) => {
      sent.set(key, air)
      const [x, z] = key.split(',').map(Number) as [number, number]
      view.columnArrived({ x, z })
      await vi.advanceTimersByTimeAsync(50)
      return far.splice(0)
    }
    expect(await arrive('-80,0'), 'nobody draws land yet').toEqual([])

    await ask(6, 0, 5, 0, 0, -5, 7, 7)
    await vi.advanceTimersByTimeAsync(50)
    expect([asked, answers.at(-1)?.requested]).toEqual([[[7, 7]], 4])
    expect(far.splice(0)).toEqual(['80,0', '0,-80'])
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(await arrive('112,112')).toEqual(['112,112'])
    expect(await arrive('112,112'), 'sent again, it has changed').toEqual(['112,112'])

    view.columnUnloadedByServer({ x: 112, z: 112 })
    view.emit('onWorldSwitch')
    expect(await arrive('128,0'), 'of the next world, which the renderer has not started').toEqual([])
    vi.useRealTimers()
  })

  it('moves over to a renderer in a worker', async () => {
    const postMessage = vi.fn()
    view.prepareForTransfer({ postMessage } as unknown as Worker)
    view.landGenerator = async chunks => landOf(chunks)
    await ask(1, 1)
    const [message, moved] = postMessage.mock.calls[0]!
    expect(message).toMatchObject({ type: 'event', eventName: 'generatedLand', args: [{ requested: 1 }] })
    // chunks, and three arrays each for the ground and for the crowns above it
    expect(moved).toHaveLength(7)
  })
})
