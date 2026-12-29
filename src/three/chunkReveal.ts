/**
 * How new chunks appear. `fade` is vanilla's Chunk Fade (its time is the `chunkFadeMs` setting), the others are drawn in the block
 * shaders of the sections that are still appearing and have a time of their own.
 */
export const CHUNK_REVEALS = ['fade', 'matrix', 'scan', 'dissolve', 'rise', 'build'] as const

export type ChunkReveal = (typeof CHUNK_REVEALS)[number]

const SECONDS: Record<Exclude<ChunkReveal, 'fade'>, number> = {
  matrix: 1.6,
  scan: 1.5,
  dissolve: 1.3,
  rise: 1.1,
  build: 1.4
}

/** A look this version does not know (saved by another one) appears like the plain fade. */
export const chunkRevealSeconds = (reveal: ChunkReveal, chunkFadeMs: number): number =>
  (SECONDS as Partial<Record<ChunkReveal, number>>)[reveal] ?? chunkFadeMs / 1000
