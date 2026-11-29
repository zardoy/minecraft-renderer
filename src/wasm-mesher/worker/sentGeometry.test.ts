import { describe, expect, it } from 'vitest'
import { fingerprintGeometry, SentGeometryTracker } from './sentGeometry'

const geometry = (light = 15, meta: unknown = { signs: {} }) => ({
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  colors: new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]),
  skyLights: new Float32Array([light, light, light]),
  blockLights: new Float32Array([0, 0, 0]),
  uvs: new Float32Array([0, 0, 1, 0, 1, 1]),
  indices: new Uint16Array([0, 1, 2]),
  meta
})

describe('fingerprintGeometry', () => {
  it('is the same for the same geometry and differs on light, shape or metadata', () => {
    const base = fingerprintGeometry(geometry())
    expect(fingerprintGeometry(geometry())).toEqual(base)
    expect(fingerprintGeometry(geometry(14))).not.toEqual(base)
    expect(fingerprintGeometry({ ...geometry(), indices: new Uint16Array([0, 2, 1]) })).not.toEqual(base)
    expect(fingerprintGeometry(geometry(15, { signs: { '1,2,3': { text: 'a' } } }))).not.toEqual(base)
    expect(fingerprintGeometry({ ...geometry(), blend: { positions: new Float32Array([0]) } })).not.toEqual(base)
  })

  it('separates arrays whose bytes would run together', () => {
    const a = fingerprintGeometry({ ...geometry(), uvs: new Float32Array([1, 2]), indices: new Uint16Array([3]) })
    const b = fingerprintGeometry({ ...geometry(), uvs: new Float32Array([1]), indices: new Uint16Array([2, 3]) })
    expect(a).not.toEqual(b)
  })

  it('reads views that do not start at a 4-byte boundary', () => {
    const buffer = new Uint8Array(11)
    buffer.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1)
    const odd = new Uint8Array(buffer.buffer, 1, 10)
    const aligned = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(fingerprintGeometry({ indices: odd, meta: null })).toEqual(fingerprintGeometry({ indices: aligned, meta: null }))
  })
})

describe('SentGeometryTracker', () => {
  const fp = (light = 15) => fingerprintGeometry(geometry(light))

  it('sends the first geometry, then answers unchanged while the renderer shows that one', () => {
    const tracker = new SentGeometryTracker()
    tracker.noteRequest('0,0,0', undefined, false)
    const first = tracker.decide('0,0,0', fp())
    expect(first.unchanged).toBe(false)
    if (first.unchanged) return
    tracker.noteRequest('0,0,0', first.geometryId, false)
    expect(tracker.decide('0,0,0', fp())).toEqual({ unchanged: true, sameAs: first.geometryId })
  })

  it('sends a changed geometry in full', () => {
    const tracker = new SentGeometryTracker()
    const first = tracker.decide('0,0,0', fp())
    if (first.unchanged) throw new Error('first is never unchanged')
    tracker.noteRequest('0,0,0', first.geometryId, false)
    const second = tracker.decide('0,0,0', fp(10))
    expect(second.unchanged).toBe(false)
  })

  it('sends in full when the renderer does not show the last sent geometry (it was dropped or is not installed yet)', () => {
    const tracker = new SentGeometryTracker()
    const first = tracker.decide('0,0,0', fp())
    if (first.unchanged) throw new Error('first is never unchanged')
    tracker.noteRequest('0,0,0', undefined, false)
    expect(tracker.decide('0,0,0', fp()).unchanged).toBe(false)
    tracker.noteRequest('0,0,0', first.geometryId - 1, false)
    expect(tracker.decide('0,0,0', fp()).unchanged).toBe(false)
  })

  it('a forced request is answered in full once', () => {
    const tracker = new SentGeometryTracker()
    const first = tracker.decide('0,0,0', fp())
    if (first.unchanged) throw new Error('first is never unchanged')
    tracker.noteRequest('0,0,0', first.geometryId, true)
    const forced = tracker.decide('0,0,0', fp())
    expect(forced.unchanged).toBe(false)
    if (forced.unchanged) return
    tracker.noteRequest('0,0,0', forced.geometryId, false)
    expect(tracker.decide('0,0,0', fp()).unchanged).toBe(true)
  })

  it('forgets an unloaded column', () => {
    const tracker = new SentGeometryTracker()
    const first = tracker.decide('16,0,32', fp())
    if (first.unchanged) throw new Error('first is never unchanged')
    tracker.noteRequest('16,0,32', first.geometryId, false)
    tracker.forgetColumn(16, 32)
    tracker.noteRequest('16,0,32', first.geometryId, false)
    expect(tracker.decide('16,0,32', fp()).unchanged).toBe(false)
  })

  it('ids of two trackers (a restarted worker) do not overlap in practice', () => {
    const a = new SentGeometryTracker().decide('k', fp())
    const b = new SentGeometryTracker().decide('k', fp())
    if (a.unchanged || b.unchanged) throw new Error('first is never unchanged')
    expect(a.geometryId).not.toBe(b.geometryId)
  })
})
