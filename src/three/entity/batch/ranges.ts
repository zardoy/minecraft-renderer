/** Gives out pieces of a buffer. A piece that is given back goes to the next one that needs exactly as much: mobs of a kind are alike. */
export class Ranges {
  /** Everything from here on was never used. */
  end = 0
  private readonly free = new Map<number, number[]>()
  private used = 0

  constructor(readonly capacity: number) {}

  /** Nothing when there is no room. */
  take(count: number): number | undefined {
    const again = this.free.get(count)?.pop()
    if (again === undefined && this.end + count > this.capacity) return undefined
    this.used += count
    if (again !== undefined) return again
    const start = this.end
    this.end += count
    return start
  }

  giveBack(start: number, count: number): void {
    this.used -= count
    if (this.used === 0) {
      this.end = 0
      this.free.clear()
      return
    }
    const list = this.free.get(count)
    if (list) list.push(start)
    else this.free.set(count, [start])
  }
}
