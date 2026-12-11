/**
 * Dirty element ranges of a CPU-side buffer, turned into `addUpdateRange` calls so a frame uploads
 * only what changed. Overlapping and touching ranges are merged; ranges closer than `mergeGap` are
 * merged too (one larger write is cheaper than many tiny ones).
 */

type UpdatableAttribute = {
  addUpdateRange(start: number, count: number): void
  clearUpdateRanges(): void
  needsUpdate: boolean
}

export class DirtyRanges {
  private starts: number[] = []
  private ends: number[] = []

  constructor(private readonly mergeGap = 256) {}

  get isEmpty(): boolean {
    return this.starts.length === 0
  }

  add(start: number, end: number): void {
    if (end <= start) return
    this.starts.push(start)
    this.ends.push(end)
  }

  clear(): void {
    this.starts.length = 0
    this.ends.length = 0
  }

  /** Merged ranges, in units of the caller (items). */
  private merged(): Array<[number, number]> {
    const order = this.starts.map((_, i) => i).sort((a, b) => this.starts[a]! - this.starts[b]!)
    const out: Array<[number, number]> = []
    for (const i of order) {
      const s = this.starts[i]!
      const e = this.ends[i]!
      const last = out.at(-1)
      if (last && s <= last[1] + this.mergeGap) last[1] = Math.max(last[1], e)
      else out.push([s, e])
    }
    return out
  }

  /**
   * Queue uploads for every attribute, scaling item ranges by each attribute's elements per item,
   * and forget the ranges. `budget` caps the items uploaded this call; the rest stays queued.
   * Returns true when ranges remain for a later frame.
   */
  flush(attributes: ReadonlyArray<readonly [UpdatableAttribute, number]>, budget = Number.POSITIVE_INFINITY): boolean {
    if (this.isEmpty) return false
    const ranges = this.merged()
    this.clear()
    let left = budget
    let queued = false
    for (const [s, e] of ranges) {
      if (left <= 0) {
        this.add(s, e)
        continue
      }
      const take = Math.min(e - s, left)
      left -= take
      queued = true
      for (const [attr, perItem] of attributes) attr.addUpdateRange(s * perItem, take * perItem)
      if (s + take < e) this.add(s + take, e)
    }
    // needsUpdate with no range would upload the whole buffer
    if (queued) for (const [attr] of attributes) attr.needsUpdate = true
    return !this.isEmpty
  }
}
