/**
 * How much far land may be asked for at once. The generator that makes it also makes the real chunks, and both share the processor with
 * everything else: on a busy machine land made the chunks of a new world take 14 s instead of 8.
 */

/** Chunks of land on their way: about 0.3 s, so that the nearest ones come first when the player moves. */
const AT_ONCE = 192
/** While chunks are made: only what is needed next to the player, about 2 ms each. */
export const COARSE_AT_ONCE = 16
/** No chunk for so long: the rest is not coming, for example because the server sees less far than the player wants to. */
const STILL_COMING_MS = 3000

export interface ChunkArrival {
  /** Of the render distance. */
  chunks: number
  shown: number
  /** Since the last one was shown. */
  quietMs: number
}

export function landAtOnce({ chunks, shown, quietMs }: ChunkArrival): number {
  if (shown >= chunks) return AT_ONCE
  if (shown > 0 && quietMs > STILL_COMING_MS) return AT_ONCE
  // while moving a few are missing all the time: one batch after the other
  return shown < chunks * 0.75 ? 0 : 1
}
