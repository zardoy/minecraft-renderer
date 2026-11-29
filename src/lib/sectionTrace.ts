/**
 * Opt-in per-section trace of the meshing pipeline: every dirty request, geometry message (shown or dropped, and why), `sectionFinished`
 * reply, covering-remesh decision and dropped remesh request of a section, newest last. Off unless turned on, so the cost when it is off is
 * one property read at each call site. Turn it on with `?sectiontrace=1` in the page URL (main-thread renderer) or
 * `backendMethods.setSectionTrace(true)` (also works for the off-thread renderer, where the renderer does not see the page URL). Read it with
 * `backendMethods.getSectionsDebugState()`; `scripts/debug/section-hole-watcher.js` shows how to find sections that stay empty.
 */
export type SectionTraceEvent = { t: number; e: string } & Record<string, unknown>

/** Events kept per section: enough to see one section's last few meshes without growing for the whole session. */
export const SECTION_TRACE_LENGTH = 24

export const sectionTrace = {
  enabled: typeof location !== 'undefined' && new URLSearchParams(location.search).get('sectiontrace') === '1'
}

const events = new Map<string, SectionTraceEvent[]>()

/** Call sites guard with `if (sectionTrace.enabled)` so the event object is not built while the trace is off. */
export const traceSection = (key: string, event: Record<string, unknown> & { e: string }) => {
  if (!sectionTrace.enabled) return
  let list = events.get(key)
  if (!list) {
    list = []
    events.set(key, list)
  }
  list.push({ t: Math.round(performance.now()), ...event })
  if (list.length > SECTION_TRACE_LENGTH) list.shift()
}

export const setSectionTraceEnabled = (enabled: boolean) => {
  sectionTrace.enabled = enabled
  if (!enabled) {
    events.clear()
    resetRemeshStats()
  }
}

export const getSectionTrace = (): Record<string, SectionTraceEvent[]> => Object.fromEntries(events)

// --- remesh redundancy -----------------------------------------------------------------------------------------------------------------
// For every mesh the mesher sends after the first one of a section: is it identical to the previous one, did only the shading (light, AO)
// change, or the geometry itself? A remesh that changes nothing is wasted work; this counts them, by what asked for the remesh.

export type RemeshChange = 'first' | 'identical' | 'shading' | 'geometry'
type Signature = { geometry: number; shading: number }

const lastSignature = new Map<string, Signature>()
const requestedBecause = new Map<string, Set<string>>()
const remeshCounts = { total: 0, first: 0, identical: 0, shading: 0, geometry: 0, dropped: 0, unchangedReplies: 0 }
const remeshByReason = new Map<string, Record<RemeshChange, number>>()

/** A remesh of `key` was asked for because of `reason` (column load, neighbour load, neighbour data arrived, block change, light...). */
export const noteDirtyReason = (key: string, reason: string) => {
  if (!sectionTrace.enabled) return
  let reasons = requestedBecause.get(key)
  if (!reasons) {
    reasons = new Set()
    requestedBecause.set(key, reasons)
  }
  reasons.add(reason)
}

const hashBytes = (hash: number, array: unknown): number => {
  if (!ArrayBuffer.isView(array)) return hash
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  let h = hash
  for (const byte of bytes) {
    h ^= byte
    h = Math.imul(h, 16_777_619) >>> 0
  }
  // separates arrays of different lengths whose bytes would otherwise run together
  return Math.imul(h ^ bytes.length, 16_777_619) >>> 0
}

type GeometryLike = Record<string, unknown> & { blend?: Record<string, unknown>; shaderCubes?: { words?: unknown } }

/** Two checksums of a mesh: its shape (what is drawn where) and its shading (light and AO values). */
export const geometrySignature = (geometry: GeometryLike | undefined): Signature => {
  let shape = 2_166_136_261
  let shading = 2_166_136_261
  if (geometry) {
    for (const name of ['positions', 'normals', 'uvs', 'indices']) shape = hashBytes(shape, geometry[name])
    for (const name of ['colors', 'skyLights', 'blockLights']) shading = hashBytes(shading, geometry[name])
    if (geometry.blend) {
      for (const name of ['positions', 'normals', 'uvs', 'indices']) shape = hashBytes(shape, geometry.blend[name])
      for (const name of ['colors', 'skyLights', 'blockLights']) shading = hashBytes(shading, geometry.blend[name])
    }
    shape = hashBytes(shape, geometry.shaderCubes?.words)
  }
  return { geometry: shape, shading }
}

/** Compares a mesh with the previous one of the same section and counts it. Returns the verdict for the trace. */
export const classifyRemesh = (key: string, geometry: GeometryLike | undefined, dropped: boolean): { change: RemeshChange; because: string } => {
  const signature = geometrySignature(geometry)
  const previous = lastSignature.get(key)
  lastSignature.set(key, signature)
  const change: RemeshChange = !previous
    ? 'first'
    : previous.geometry !== signature.geometry
      ? 'geometry'
      : previous.shading !== signature.shading
        ? 'shading'
        : 'identical'
  const because = [...(requestedBecause.get(key) ?? [])].sort().join('+') || 'unknown'
  requestedBecause.delete(key)
  remeshCounts.total++
  remeshCounts[change]++
  if (dropped) remeshCounts.dropped++
  let row = remeshByReason.get(because)
  if (!row) {
    row = { first: 0, identical: 0, shading: 0, geometry: 0 }
    remeshByReason.set(because, row)
  }
  row[change]++
  return { change, because }
}

/** The mesher answered `unchanged`: an identical remesh (the mesh on screen stays), counted like one plus as a reply without arrays. */
export const classifyUnchangedRemesh = (key: string, dropped: boolean): { change: RemeshChange; because: string } => {
  const because = [...(requestedBecause.get(key) ?? [])].sort().join('+') || 'unknown'
  requestedBecause.delete(key)
  remeshCounts.total++
  remeshCounts.identical++
  remeshCounts.unchangedReplies++
  if (dropped) remeshCounts.dropped++
  let row = remeshByReason.get(because)
  if (!row) {
    row = { first: 0, identical: 0, shading: 0, geometry: 0 }
    remeshByReason.set(because, row)
  }
  row.identical++
  return { change: 'identical', because }
}

export const getRemeshStats = () => ({ ...remeshCounts, byReason: Object.fromEntries(remeshByReason) })

const installedSignatures = new Map<string, string>()
const signatureText = (signature: Signature) => `${signature.geometry.toString(36)}:${signature.shading.toString(36)}`

/** The renderer installed this mesh for the section (what is on screen, unlike the newest mesh received, which may have been dropped). */
export const noteInstalledSignature = (key: string, geometry: GeometryLike | undefined) => {
  if (!sectionTrace.enabled) return
  installedSignatures.set(key, signatureText(geometrySignature(geometry)))
}

export const getInstalledSignatures = (): Record<string, string> => Object.fromEntries(installedSignatures)

/** Checksum of the newest mesh of each section ("geometry:shading"), to check that two runs of the same replay end with the same world. */
export const getSectionSignatures = (): Record<string, string> =>
  Object.fromEntries([...lastSignature].map(([key, signature]) => [key, `${signature.geometry.toString(36)}:${signature.shading.toString(36)}`]))

export const resetRemeshStats = () => {
  lastSignature.clear()
  installedSignatures.clear()
  requestedBecause.clear()
  remeshByReason.clear()
  for (const key of Object.keys(remeshCounts) as Array<keyof typeof remeshCounts>) remeshCounts[key] = 0
}
