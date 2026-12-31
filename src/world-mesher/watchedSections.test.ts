import { describe, expect, it } from 'vitest'
import { WatchedSections } from './watchedSections'

const setup = () => {
  const sent: Array<{ light: string[]; blocks: string[] }> = []
  const clock = { now: 0 }
  const watched = new WatchedSections(
    ({ light, blocks }) => sent.push({ light, blocks }),
    () => clock.now
  )
  return { sent, clock, watched }
}
const messages = () => Promise.resolve()

describe('WatchedSections', () => {
  it('asks once for all sections read in a frame', async () => {
    const { sent, watched } = setup()
    expect(watched.getLight(1, 2, 3)).toBeUndefined()
    watched.getLight(4, 5, 6)
    watched.getLight(-1, -17, 16)
    watched.getBlockState(0, 0, 0)
    await messages()
    expect(sent).toEqual([{ light: ['0,0,0', '-1,-2,1'], blocks: ['0,0,0'] }])
    watched.getLight(1, 2, 3)
    await messages()
    expect(sent).toHaveLength(1)
  })

  it('reads the cell and says when it may have changed', () => {
    const { watched } = setup()
    expect(watched.getLightRevision(-1, 5, 3)).toBe(0)
    const light = new Uint8Array(4096)
    light[15 + 3 * 16 + 5 * 256] = 0xe4
    watched.received('-1,0,0', light, undefined)
    expect(watched.getLight(-1, 5, 3)).toBe(0xe4)
    const revision = watched.getLightRevision(-1, 5, 3)
    expect(revision).toBeGreaterThan(0)
    watched.received('-1,0,0', Uint8Array.of(0xf0), undefined)
    expect(watched.getLight(-1, 5, 3)).toBe(0xf0)
    expect(watched.getLightRevision(-1, 5, 3)).toBeGreaterThan(revision)
  })

  it('forgets sections nobody reads any more', async () => {
    const { sent, clock, watched } = setup()
    watched.getLight(0, 0, 0)
    watched.getLight(100, 0, 0)
    await messages()
    for (clock.now = 0; clock.now <= 8000; clock.now += 500) watched.getLight(0, 0, 0)
    await messages()
    expect(sent.at(-1)!.light).toEqual(['0,0,0'])
    watched.received('6,0,0', Uint8Array.of(1), undefined) // was on its way
    expect(watched.getLight(100, 0, 0)).toBeUndefined()
  })

  it('knows nothing about an unloaded chunk', () => {
    const { watched } = setup()
    watched.getLight(5, 5, 5)
    watched.received('0,0,0', Uint8Array.of(7), undefined)
    watched.forgetColumn(0, 0)
    expect(watched.getLight(5, 5, 5)).toBeUndefined()
    watched.received('0,0,0', Uint8Array.of(8), undefined)
    expect(watched.getLight(5, 5, 5)).toBe(8)
  })
})
