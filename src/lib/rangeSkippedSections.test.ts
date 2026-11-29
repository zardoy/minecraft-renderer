import { describe, expect, it } from 'vitest'
import { RangeSkippedSections } from './rangeSkippedSections'

const always = () => true
const never = () => false

describe('RangeSkippedSections', () => {
  it('gives a skipped section back once it is in range and its column is loaded', () => {
    const skipped = new RangeSkippedSections()
    skipped.add(-656, 48, -448)
    expect(skipped.takeInRange(never, always)).toEqual([])
    expect(skipped.size).toBe(1)
    expect(skipped.takeInRange(always, always)).toEqual([{ x: -656, y: 48, z: -448 }])
    expect(skipped.size).toBe(0)
  })

  it('keeps sections that are still out of range and returns only the ones that came into range', () => {
    const skipped = new RangeSkippedSections()
    skipped.add(-656, 0, -448)
    skipped.add(-624, 0, -448)
    const ready = skipped.takeInRange(x => x === -656, always)
    expect(ready).toEqual([{ x: -656, y: 0, z: -448 }])
    expect(skipped.size).toBe(1)
  })

  it('forgets sections of unloaded columns instead of returning them', () => {
    const skipped = new RangeSkippedSections()
    skipped.add(-656, 0, -448)
    expect(skipped.takeInRange(always, never)).toEqual([])
    expect(skipped.size).toBe(0)
  })

  it('forgets one column on request and everything on clear', () => {
    const skipped = new RangeSkippedSections()
    skipped.add(0, 0, 0)
    skipped.add(0, 16, 0)
    skipped.add(16, 0, 0)
    skipped.forgetColumn(0, 0)
    expect(skipped.size).toBe(1)
    skipped.clear()
    expect(skipped.size).toBe(0)
  })

  it('does not hold a section twice and drops the oldest ones past the limit', () => {
    const skipped = new RangeSkippedSections(2)
    skipped.add(0, 0, 0)
    skipped.add(0, 0, 0)
    expect(skipped.size).toBe(1)
    skipped.add(16, 0, 0)
    skipped.add(32, 0, 0)
    expect(skipped.size).toBe(2)
    expect(skipped.takeInRange(always, always).map(s => s.x)).toEqual([16, 32])
  })
})
