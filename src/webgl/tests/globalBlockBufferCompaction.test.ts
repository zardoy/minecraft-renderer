import { test, expect } from 'vitest'
import * as THREE from 'three'
import { WORD2 } from '../../mesher-shared/shaderCubeFormat'
import { GlobalBlockBuffer } from '../globalBlockBuffer'
import { buildVisibleCubeSpans } from '../cubeDrawSpans'
import { createCubeBlockMaterial, setCubeShadingTheme } from '../shaders/cubeBlockShader'

test('setCubeShadingTheme: maps theme and cardinalLight to shader uniforms', () => {
  const mat = createCubeBlockMaterial()
  setCubeShadingTheme(mat, 'vanilla', 'default')
  expect(mat.uniforms.u_shadingTheme.value).toBe(0)
  expect(mat.uniforms.u_cardinalLight.value).toBe(0)
  setCubeShadingTheme(mat, 'high-contrast', 'nether')
  expect(mat.uniforms.u_shadingTheme.value).toBe(1)
  expect(mat.uniforms.u_cardinalLight.value).toBe(1)
  mat.dispose()
})

test('GlobalBlockBuffer: free-list reuses slot with EMPTY sentinel', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  const words = new Uint32Array([1, 2, 0, 0, 3, 4, 0, 0])
  buffer.addSection('a', words, 2)
  expect(buffer.mesh.geometry.instanceCount).toBe(2)

  buffer.removeSection('a')
  const w2Attr = buffer.mesh.geometry.getAttribute('a_w2') as THREE.InstancedBufferAttribute
  expect(w2Attr.array[0]! & (1 << WORD2.EMPTY_SHIFT)).not.toBe(0)
  expect(w2Attr.array[1]! & (1 << WORD2.EMPTY_SHIFT)).not.toBe(0)

  const wordsB = new Uint32Array([5, 6, 0, 16])
  buffer.addSection('b', wordsB, 1)
  expect(buffer.mesh.geometry.getAttribute('a_w0').array[0]).toBe(5)

  buffer.dispose()
  mat.dispose()
})

type BufferInternals = {
  pendingRanges: Array<{ start: number; end: number }>
  pendingMove: { key: string; oldStart: number; newStart: number; count: number } | null
}

/** True if some queued (not-yet-uploaded) dirty range covers [start, end] — i.e. it WILL hit the GPU. */
function rangeQueuedForUpload(buffer: GlobalBlockBuffer, start: number, end: number): boolean {
  return getBufferInternals(buffer).pendingRanges.some(r => r.start <= end && r.end >= start)
}

function getBufferInternals(buffer: GlobalBlockBuffer): BufferInternals {
  return buffer as unknown as BufferInternals
}

function drainAllUploads(buffer: GlobalBlockBuffer): void {
  while (getBufferInternals(buffer).pendingRanges.length) buffer.uploadDirtyRange()
}

function makeSectionWords(faceW0: number[]): Uint32Array {
  const words = new Uint32Array(faceW0.length * 4)
  for (let i = 0; i < faceW0.length; i++) {
    words[i * 4] = faceW0[i]!
    words[i * 4 + 1] = 0
    words[i * 4 + 2] = 0
    words[i * 4 + 3] = 0
  }
  return words
}

function readSectionFaceWords(buffer: GlobalBlockBuffer, key: string): number[] {
  const slot = buffer.getSectionSlot(key)
  if (!slot) throw new Error(`missing section ${key}`)
  const geo = buffer.mesh.geometry
  const w0 = (geo.getAttribute('a_w0') as THREE.InstancedBufferAttribute).array as Uint32Array
  const w1 = (geo.getAttribute('a_w1') as THREE.InstancedBufferAttribute).array as Uint32Array
  const w2 = (geo.getAttribute('a_w2') as THREE.InstancedBufferAttribute).array as Uint32Array
  const w3 = (geo.getAttribute('a_w3') as THREE.InstancedBufferAttribute).array as Uint32Array
  const out: number[] = []
  for (let i = 0; i < slot.count; i++) {
    const idx = slot.start + i
    out.push(w0[idx]!, w1[idx]!, w2[idx]!, w3[idx]!)
  }
  return out
}

function finishCurrentMove(buffer: GlobalBlockBuffer): void {
  drainAllUploads(buffer)
  buffer.compactStep()
}

function isEmptyFace(buffer: GlobalBlockBuffer, index: number): boolean {
  const w2 = (buffer.mesh.geometry.getAttribute('a_w2') as THREE.InstancedBufferAttribute).array as Uint32Array
  return (w2[index]! & (1 << WORD2.EMPTY_SHIFT)) !== 0
}

test('GlobalBlockBuffer: compaction lowers watermark after interior-hole churn', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', makeSectionWords([30]), 1)
  expect(buffer.mesh.geometry.instanceCount).toBe(3)

  buffer.removeSection('b')
  drainAllUploads(buffer)
  expect(buffer.mesh.geometry.instanceCount).toBe(3)

  buffer.compactStep()
  finishCurrentMove(buffer)

  expect(buffer.mesh.geometry.instanceCount).toBe(2)
  expect(buffer.getSectionSlot('c')).toEqual({ start: 1, count: 1 })
  expect(readSectionFaceWords(buffer, 'c')[0]).toBe(30)
  expect(readSectionFaceWords(buffer, 'a')[0]).toBe(10)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: compaction preserves surviving section data', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([11, 12]), 2)
  buffer.addSection('b', makeSectionWords([21]), 1)
  buffer.addSection('c', makeSectionWords([31, 32, 33]), 3)
  const expectedA = readSectionFaceWords(buffer, 'a')
  const expectedC = readSectionFaceWords(buffer, 'c')

  buffer.removeSection('b')
  drainAllUploads(buffer)
  buffer.compactStep()
  finishCurrentMove(buffer)

  expect(readSectionFaceWords(buffer, 'a')).toEqual(expectedA)
  expect(readSectionFaceWords(buffer, 'c')).toEqual(expectedC)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: compaction defers instanceCount shrink until upload completes', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', makeSectionWords([30]), 1)
  buffer.removeSection('b')
  drainAllUploads(buffer)

  buffer.compactStep()
  expect(getBufferInternals(buffer).pendingMove).not.toBeNull()
  expect(buffer.mesh.geometry.instanceCount).toBe(3)

  finishCurrentMove(buffer)
  expect(getBufferInternals(buffer).pendingMove).toBeNull()
  expect(buffer.mesh.geometry.instanceCount).toBe(2)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: compaction runs one move at a time', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', makeSectionWords([30]), 1)
  buffer.addSection('d', makeSectionWords([40]), 1)
  buffer.addSection('e', makeSectionWords([50]), 1)
  buffer.removeSection('b')
  buffer.removeSection('d')
  drainAllUploads(buffer)

  buffer.compactStep()
  const moveAfterFirst = getBufferInternals(buffer).pendingMove
  expect(moveAfterFirst).not.toBeNull()

  buffer.compactStep()
  expect(getBufferInternals(buffer).pendingMove).toEqual(moveAfterFirst)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: compaction skips when fragmentation is below threshold', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', makeSectionWords([30]), 1)
  buffer.addSection('d', makeSectionWords([40]), 1)
  buffer.removeSection('b')
  drainAllUploads(buffer)
  expect(buffer.mesh.geometry.instanceCount).toBe(4)

  buffer.compactStep()
  expect(getBufferInternals(buffer).pendingMove).toBeNull()
  expect(buffer.mesh.geometry.instanceCount).toBe(4)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: interior-fallback move uploads EMPTY over old slot still in draw range', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  // A[0,2) B[2,2) C[4,3) — remove A; C (count 3) cannot fit hole [0,2), so B moves down.
  buffer.addSection('a', makeSectionWords([10, 11]), 2)
  buffer.addSection('b', makeSectionWords([20, 21]), 2)
  buffer.addSection('c', makeSectionWords([30, 31, 32]), 3)
  expect(buffer.mesh.geometry.instanceCount).toBe(7)

  buffer.removeSection('a')
  drainAllUploads(buffer)

  buffer.compactStep()
  expect(getBufferInternals(buffer).pendingMove?.key).toBe('b')
  expect(getBufferInternals(buffer).pendingMove?.oldStart).toBe(2)
  finishCurrentMove(buffer)

  // Guards the High fix: the vacated old slot [2,3] is still inside the draw range, so it MUST be
  // queued for GPU upload (markDirty). Checking isEmptyFace alone is insufficient — the CPU-backed
  // attribute array is cleared regardless; only the pending upload range proves the GPU is told.
  expect(rangeQueuedForUpload(buffer, 2, 3)).toBe(true)

  expect(buffer.mesh.geometry.instanceCount).toBe(7)
  expect(buffer.getSectionSlot('b')).toEqual({ start: 0, count: 2 })
  expect(readSectionFaceWords(buffer, 'b')[0]).toBe(20)
  expect(isEmptyFace(buffer, 2)).toBe(true)
  expect(isEmptyFace(buffer, 3)).toBe(true)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: removeSection during pending move clears old GPU copy', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', makeSectionWords([30]), 1)
  buffer.removeSection('b')
  drainAllUploads(buffer)

  buffer.compactStep()
  expect(getBufferInternals(buffer).pendingMove?.key).toBe('c')

  buffer.removeSection('c')
  expect(getBufferInternals(buffer).pendingMove).toBeNull()
  // The in-flight old copy at index 2 must be queued for upload, not just cleared in CPU memory.
  expect(rangeQueuedForUpload(buffer, 2, 2)).toBe(true)
  drainAllUploads(buffer)

  expect(buffer.hasSection('c')).toBe(false)
  expect(isEmptyFace(buffer, 2)).toBe(true)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: takeSectionData during pending move clears old GPU copy', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10, 11]), 2)
  buffer.addSection('b', makeSectionWords([20, 21]), 2)
  buffer.addSection('c', makeSectionWords([30, 31, 32]), 3)
  buffer.removeSection('a')
  drainAllUploads(buffer)

  buffer.compactStep()
  expect(getBufferInternals(buffer).pendingMove?.key).toBe('b')

  const taken = buffer.takeSectionData('b')
  expect(taken?.words[0]).toBe(20)
  expect(taken?.words[4]).toBe(21)
  expect(getBufferInternals(buffer).pendingMove).toBeNull()
  // The in-flight old copy at [2,3] must be queued for upload, not just cleared in CPU memory.
  expect(rangeQueuedForUpload(buffer, 2, 3)).toBe(true)
  drainAllUploads(buffer)

  expect(buffer.hasSection('b')).toBe(false)
  expect(isEmptyFace(buffer, 2)).toBe(true)
  expect(isEmptyFace(buffer, 3)).toBe(true)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: takeSectionData reads relocated section slot', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  const cWords = makeSectionWords([30, 31])
  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', cWords, 2)
  buffer.removeSection('b')
  drainAllUploads(buffer)
  buffer.compactStep()
  finishCurrentMove(buffer)

  const taken = buffer.takeSectionData('c')
  expect(taken?.count).toBe(2)
  expect(taken?.words[0]).toBe(30)
  expect(taken?.words[4]).toBe(31)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: pendingMove draw start uses oldStart for visible spans', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  buffer.addSection('a', makeSectionWords([10]), 1)
  buffer.addSection('b', makeSectionWords([20]), 1)
  buffer.addSection('c', makeSectionWords([30]), 1)
  buffer.removeSection('b')
  drainAllUploads(buffer)

  buffer.compactStep()
  const move = buffer.getPendingMove()
  expect(move?.key).toBe('c')

  const slotStart = buffer.getSectionSlot('c')!.start
  expect(buffer.getSectionDrawStart('c')).toBe(move!.oldStart)
  expect(buffer.getSectionDrawStart('c')).not.toBe(slotStart)

  const spans = buildVisibleCubeSpans([{ start: buffer.getSectionDrawStart('c')!, count: 1 }], buffer.getHighWatermark())
  expect(spans[0]?.start).toBe(move!.oldStart)

  buffer.dispose()
  mat.dispose()
})

test('GlobalBlockBuffer: uploadDirtyRange budgets large dirty span across frames', () => {
  const scene = new THREE.Scene()
  const mat = createCubeBlockMaterial()
  const buffer = new GlobalBlockBuffer(mat, scene)

  const faceCount = 20_000
  const words = new Uint32Array(faceCount * 4)
  for (let i = 0; i < faceCount; i++) {
    const src = i * 4
    words[src] = i + 1
    words[src + 1] = 0
    words[src + 2] = 0
    words[src + 3] = 0
  }
  buffer.addSection('big', words, faceCount)

  const w0Attr = buffer.mesh.geometry.getAttribute('a_w0') as THREE.InstancedBufferAttribute
  buffer.uploadDirtyRange()
  expect(w0Attr.updateRanges[0].start).toBe(0)
  expect(w0Attr.updateRanges[0].count).toBe(15_000)

  buffer.uploadDirtyRange()
  expect(w0Attr.updateRanges[0].start).toBe(15_000)
  expect(w0Attr.updateRanges[0].count).toBe(5_000)

  buffer.uploadDirtyRange()
  expect((buffer as unknown as { pendingRanges: unknown[] }).pendingRanges).toHaveLength(0)

  buffer.dispose()
  mat.dispose()
})
