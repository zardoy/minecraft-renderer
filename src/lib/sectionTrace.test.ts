import { afterEach, describe, expect, it } from 'vitest'
import {
  SECTION_TRACE_LENGTH,
  classifyRemesh,
  geometrySignature,
  getRemeshStats,
  getSectionTrace,
  noteDirtyReason,
  sectionTrace,
  setSectionTraceEnabled,
  traceSection
} from './sectionTrace'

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

describe('remesh redundancy', () => {
  const mesh = (positions: number[], colors: number[] = [1, 1, 1], indices: number[] = [0, 1, 2]) => ({
    positions: new Float32Array(positions),
    colors: new Float32Array(colors),
    skyLights: new Float32Array([1]),
    blockLights: new Float32Array([0]),
    indices: new Uint16Array(indices)
  })

  it('separates what is drawn from how it is shaded', () => {
    const base = geometrySignature(mesh([0, 0, 0, 1, 0, 0, 0, 1, 0]))
    const same = geometrySignature(mesh([0, 0, 0, 1, 0, 0, 0, 1, 0]))
    const darker = geometrySignature(mesh([0, 0, 0, 1, 0, 0, 0, 1, 0], [0.5, 0.5, 0.5]))
    const moved = geometrySignature(mesh([0, 0, 0, 2, 0, 0, 0, 1, 0]))
    expect(same).toEqual(base)
    expect(darker.geometry).toBe(base.geometry)
    expect(darker.shading).not.toBe(base.shading)
    expect(moved.geometry).not.toBe(base.geometry)
  })

  it('counts the first mesh of a section, then identical, shading-only and geometry changes, by reason', () => {
    setSectionTraceEnabled(true)
    const key = '0,64,0'
    noteDirtyReason(key, 'column-own')
    expect(classifyRemesh(key, mesh([0, 0, 0, 1, 0, 0, 0, 1, 0]), false).change).toBe('first')
    noteDirtyReason(key, 'neighbor-of-new-column')
    expect(classifyRemesh(key, mesh([0, 0, 0, 1, 0, 0, 0, 1, 0]), false)).toEqual({ change: 'identical', because: 'neighbor-of-new-column' })
    noteDirtyReason(key, 'light-publication')
    noteDirtyReason(key, 'neighbor-of-new-column')
    expect(classifyRemesh(key, mesh([0, 0, 0, 1, 0, 0, 0, 1, 0], [0.5, 0.5, 0.5]), true)).toEqual({
      change: 'shading',
      because: 'light-publication+neighbor-of-new-column'
    })
    classifyRemesh(key, mesh([0, 0, 0, 2, 0, 0, 0, 1, 0]), false)
    const stats = getRemeshStats()
    expect(stats).toMatchObject({ total: 4, first: 1, identical: 1, shading: 1, geometry: 1, dropped: 1 })
    expect(stats.byReason['neighbor-of-new-column']).toEqual({ first: 0, identical: 1, shading: 0, geometry: 0 })
    expect(stats.byReason.unknown).toEqual({ first: 0, identical: 0, shading: 0, geometry: 1 })
  })

  it('treats a section without a mesh as a mesh with nothing in it', () => {
    setSectionTraceEnabled(true)
    expect(classifyRemesh('0,0,0', undefined, false).change).toBe('first')
    expect(classifyRemesh('0,0,0', undefined, false).change).toBe('identical')
  })

  it('starts counting from zero after the trace was turned off', () => {
    setSectionTraceEnabled(true)
    classifyRemesh('0,0,0', undefined, false)
    setSectionTraceEnabled(false)
    expect(getRemeshStats().total).toBe(0)
  })
})
