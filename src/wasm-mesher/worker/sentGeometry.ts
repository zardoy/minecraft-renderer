/**
 * About 45% of the meshes a mesher sends are identical to the mesh already on screen (a light change in cells no face samples, a neighbour
 * that arrived after its data was already used, a repeated request). Sending them again costs the main thread / render worker a geometry
 * transfer, a buffer rebuild and a GPU upload for nothing. The mesher remembers a checksum of the last geometry it sent per section; when the
 * new one matches it and the renderer says that geometry is what it shows, it sends a small `unchanged` reply instead.
 */

type Views = ArrayBufferView | ArrayLike<number> | undefined | null

/** Two independent 32-bit checksums (64 bits together) over the bytes of typed arrays and a metadata string. */
export type GeometryFingerprint = { a: number; b: number }

const mixWord = (state: { a: number; b: number }, word: number) => {
  state.a = Math.imul(state.a ^ word, 16_777_619) >>> 0
  state.b = (Math.imul(state.b, 31) + word + ((state.b >>> 15) ^ word)) >>> 0
}

const mixView = (state: { a: number; b: number }, view: Views) => {
  if (!view) {
    mixWord(state, 0x9e37_79b9)
    return
  }
  if (!ArrayBuffer.isView(view)) {
    // plain number arrays (empty sections): hash the values
    mixWord(state, view.length + 0x5bd1_e995)
    const f64 = new Float64Array(1)
    const u32 = new Uint32Array(f64.buffer)
    for (let i = 0; i < view.length; i++) {
      f64[0] = view[i]!
      mixWord(state, u32[0]!)
      mixWord(state, u32[1]!)
    }
    return
  }
  const { buffer, byteOffset, byteLength } = view
  mixWord(state, byteLength)
  const words = Math.floor(byteLength / 4)
  if (byteOffset % 4 === 0) {
    const u32 = new Uint32Array(buffer, byteOffset, words)
    for (let i = 0; i < words; i++) mixWord(state, u32[i]!)
  } else {
    const dv = new DataView(buffer, byteOffset, byteLength)
    for (let i = 0; i < words; i++) mixWord(state, dv.getUint32(i * 4, true))
  }
  const tail = new Uint8Array(buffer, byteOffset + words * 4, byteLength - words * 4)
  for (const byte of tail) mixWord(state, byte)
}

const mixString = (state: { a: number; b: number }, text: string) => {
  mixWord(state, text.length)
  for (let i = 0; i < text.length; i++) mixWord(state, text.charCodeAt(i))
}

type GeometryArrays = {
  positions?: Views
  normals?: Views
  colors?: Views
  skyLights?: Views
  blockLights?: Views
  uvs?: Views
  indices?: Views
}

export type FingerprintInput = GeometryArrays & {
  blend?: GeometryArrays
  shaderCubes?: { words?: Views; count?: number }
  /** everything else the renderer reads from the geometry message (block entities, visibility, counts) */
  meta: unknown
}

export function fingerprintGeometry(geometry: FingerprintInput): GeometryFingerprint {
  const state = { a: 2_166_136_261, b: 5381 }
  for (const part of [geometry, geometry.blend]) {
    if (!part) {
      mixWord(state, 1)
      continue
    }
    mixView(state, part.positions)
    mixView(state, part.normals)
    mixView(state, part.colors)
    mixView(state, part.skyLights)
    mixView(state, part.blockLights)
    mixView(state, part.uvs)
    mixView(state, part.indices)
  }
  mixView(state, geometry.shaderCubes?.words)
  mixWord(state, geometry.shaderCubes?.count ?? 0)
  mixString(state, JSON.stringify(geometry.meta) ?? '')
  return { a: state.a, b: state.b }
}

export type SendDecision = { unchanged: true; sameAs: number } | { unchanged: false; geometryId: number }

export class SentGeometryTracker {
  /** ids start at a random point so ids of an earlier worker (before a restart) never match this one's */
  private nextId = Math.floor(Math.random() * 2 ** 30) * 1024 + 1
  private readonly sent = new Map<string, { id: number; a: number; b: number }>()
  /** the geometry id the renderer said it shows, from the newest dirty request of the section */
  private readonly shown = new Map<string, number>()
  private readonly forceFull = new Set<string>()
  /** on once the renderer sends what it shows (`installedGeometryId`, null for nothing): checksums are skipped until then */
  enabled = false

  noteRequest(key: string, installedGeometryId: unknown, forceGeometry: unknown) {
    if (installedGeometryId !== undefined) this.enabled = true
    if (typeof installedGeometryId === 'number') this.shown.set(key, installedGeometryId)
    else this.shown.delete(key)
    if (forceGeometry === true) this.forceFull.add(key)
  }

  decide(key: string, fingerprint: GeometryFingerprint): SendDecision {
    const last = this.sent.get(key)
    const force = this.forceFull.delete(key)
    if (!force && last && last.a === fingerprint.a && last.b === fingerprint.b && this.shown.get(key) === last.id) {
      return { unchanged: true, sameAs: last.id }
    }
    const geometryId = this.nextId++
    this.sent.set(key, { id: geometryId, a: fingerprint.a, b: fingerprint.b })
    return { unchanged: false, geometryId }
  }

  /** an error mesh or no mesh was sent: the next one is compared with nothing */
  forget(key: string) {
    this.sent.delete(key)
    this.shown.delete(key)
    this.forceFull.delete(key)
  }

  forgetColumn(x: number, z: number) {
    for (const map of [this.sent, this.shown]) {
      for (const key of map.keys()) {
        if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) map.delete(key)
      }
    }
    for (const key of this.forceFull) {
      if (key.startsWith(`${x},`) && key.endsWith(`,${z}`)) this.forceFull.delete(key)
    }
  }

  clear() {
    this.sent.clear()
    this.shown.clear()
    this.forceFull.clear()
  }
}
