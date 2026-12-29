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

  const ask = async (...chunks: number[]) => view.handleRequest({ type: 'generateLand', chunks: Int32Array.from(chunks) })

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
