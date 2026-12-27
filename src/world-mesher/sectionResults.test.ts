import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GROUP_TIMEOUT_MS, SectionResults, type SectionResult } from './sectionResults'

const result = (sx: number, revision: number, group = 0, groupSize = 0): SectionResult => ({ sx, sy: 0, sz: 0, revision, group, groupSize })

describe('SectionResults', () => {
  let frames: Array<Array<[number, number]>>
  let loaded: Set<number>
  let results: SectionResults

  beforeEach(() => {
    vi.useFakeTimers()
    frames = []
    loaded = new Set([0, 1, 2, 3])
    results = new SectionResults({
      isLoaded: sx => loaded.has(sx),
      show: shown => frames.push(shown.map(({ sx, revision }) => [sx, revision]))
    })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('the newest revision wins, whatever comes first', () => {
    for (const revision of [2, 5, 3, 5, 6]) results.add(result(0, revision))
    expect(frames).toEqual([[[0, 2]], [[0, 5]], [[0, 6]]])
  })

  it('a group is shown at once when its last section is there', () => {
    results.add(result(0, 10, 1, 3))
    results.add(result(1, 11, 1, 3))
    results.add(result(3, 9))
    expect(frames).toEqual([[[3, 9]]])
    results.add(result(2, 12, 1, 3))
    expect(frames[1]).toEqual([
      [0, 10],
      [1, 11],
      [2, 12]
    ])
  })

  it('a section of a group that something newer replaced meanwhile stays new', () => {
    results.add(result(0, 10, 1, 2))
    results.add(result(0, 20))
    results.add(result(1, 11, 1, 2))
    expect(frames).toEqual([[[0, 20]], [[1, 11]]])
  })

  it('does not wait for a group forever', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    results.add(result(0, 10, 1, 2))
    vi.advanceTimersByTime(GROUP_TIMEOUT_MS)
    expect(frames).toEqual([[[0, 10]]])
    expect(warn).toHaveBeenCalledOnce()
    results.add(result(1, 11, 1, 2))
    expect(frames[1]).toEqual([[1, 11]])
  })

  it('throws away what belongs to an unloaded chunk, and starts new when it is loaded again', () => {
    results.add(result(0, 50))
    loaded.delete(0)
    results.forgetColumn(0, 0, 0, 0)
    results.add(result(0, 60))
    expect(frames).toHaveLength(1)
    loaded.add(0)
    results.add(result(0, 61))
    expect(frames).toHaveLength(2)
  })

  it('an unloaded chunk does not hold its group back', () => {
    loaded.delete(1)
    results.add(result(0, 10, 1, 2))
    results.add(result(1, 11, 1, 2))
    expect(frames).toEqual([[[0, 10]]])
  })

  it('another world starts with nothing', () => {
    results.add(result(0, 50))
    results.add(result(1, 51, 1, 2))
    results.clear()
    vi.advanceTimersByTime(GROUP_TIMEOUT_MS * 2)
    results.add(result(0, 1))
    expect(frames).toEqual([[[0, 50]], [[0, 1]]])
  })
})
