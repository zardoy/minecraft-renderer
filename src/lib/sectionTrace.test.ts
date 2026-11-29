import { afterEach, describe, expect, it } from 'vitest'
import { SECTION_TRACE_LENGTH, getSectionTrace, sectionTrace, setSectionTraceEnabled, traceSection } from './sectionTrace'

afterEach(() => setSectionTraceEnabled(false))

describe('section trace', () => {
  it('records nothing while it is off', () => {
    setSectionTraceEnabled(false)
    traceSection('0,64,0', { e: 'dirty' })
    expect(getSectionTrace()).toEqual({})
  })

  it('records events per section in order once it is on', () => {
    setSectionTraceEnabled(true)
    traceSection('0,64,0', { e: 'dirty', waiting: 1 })
    traceSection('0,64,0', { e: 'geometry', dropped: true })
    traceSection('16,64,0', { e: 'dirty', waiting: 1 })
    const trace = getSectionTrace()
    expect(trace['0,64,0']!.map(event => event.e)).toEqual(['dirty', 'geometry'])
    expect(trace['0,64,0']![0]).toMatchObject({ e: 'dirty', waiting: 1 })
    expect(typeof trace['0,64,0']![0]!.t).toBe('number')
    expect(Object.keys(trace)).toEqual(['0,64,0', '16,64,0'])
  })

  it('keeps only the newest events of a section', () => {
    setSectionTraceEnabled(true)
    for (let i = 0; i < SECTION_TRACE_LENGTH + 5; i++) traceSection('0,0,0', { e: 'dirty', i })
    const list = getSectionTrace()['0,0,0']!
    expect(list).toHaveLength(SECTION_TRACE_LENGTH)
    expect(list.at(-1)).toMatchObject({ i: SECTION_TRACE_LENGTH + 4 })
    expect(list[0]).toMatchObject({ i: 5 })
  })

  it('forgets everything when it is turned off', () => {
    setSectionTraceEnabled(true)
    traceSection('0,0,0', { e: 'dirty' })
    setSectionTraceEnabled(false)
    expect(sectionTrace.enabled).toBe(false)
    expect(getSectionTrace()).toEqual({})
  })
})
