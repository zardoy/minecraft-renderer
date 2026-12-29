import type { MesherGeometryOutput } from '../mesher-shared/shared'

const hashBytes = (hash: number, array: unknown): number => {
  if (!ArrayBuffer.isView(array)) return hash
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16_777_619) >>> 0
  // separates arrays of different lengths whose bytes would otherwise run together
  return Math.imul(hash ^ bytes.length, 16_777_619) >>> 0
}

const START = 2_166_136_261

/** Checksum of a mesh, "shape:shading" (what is drawn where, and the light on it). No mesh and a mesh without triangles are the same. */
export const meshSignature = (geometry: MesherGeometryOutput | undefined): string => {
  let [shape, shading] = [START, START]
  for (const bucket of [geometry, geometry?.blend]) {
    if (!bucket || bucket.indices.length === 0) continue
    for (const name of ['positions', 'normals', 'uvs', 'indices'] as const) shape = hashBytes(shape, bucket[name])
    for (const name of ['colors', 'skyLights', 'blockLights'] as const) shading = hashBytes(shading, bucket[name])
  }
  shading = hashBytes(shading, geometry?.blend?.waterDepths)
  if (geometry?.shaderCubes?.count) shape = hashBytes(shape, geometry.shaderCubes.words)
  return `${shape.toString(36)}:${shading.toString(36)}`
}
