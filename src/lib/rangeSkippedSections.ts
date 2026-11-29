/**
 * Remesh requests the renderer dropped because the section was outside the view distance of the camera's chunk at that moment. A column
 * can be loaded while the camera's chunk is one step off (the player crosses a border while it loads, or turns back), and with a small view
 * distance that margin is a single chunk. Nothing asked for those sections again when the camera came back, so they stayed without a mesh
 * until something else dirtied them. They are kept here and sent again once the camera's chunk changes and they are in range.
 */
export type SkippedSection = { x: number; y: number; z: number }

export class RangeSkippedSections {
  private readonly sections = new Map<string, SkippedSection>()

  /** @param maxSections upper bound, the oldest entries go first (a section only matters while its column stays loaded) */
  constructor(private readonly maxSections = 4096) {}

  get size() {
    return this.sections.size
  }

  add(x: number, y: number, z: number) {
    const key = `${x},${y},${z}`
    // re-adding moves it to the newest position
    this.sections.delete(key)
    this.sections.set(key, { x, y, z })
    if (this.sections.size > this.maxSections) {
      const oldest = this.sections.keys().next().value
      if (oldest !== undefined) this.sections.delete(oldest)
    }
  }

  /** The column was unloaded: its sections need nothing any more. */
  forgetColumn(x: number, z: number) {
    for (const [key, section] of this.sections) {
      if (section.x === x && section.z === z) this.sections.delete(key)
    }
  }

  clear() {
    this.sections.clear()
  }

  /** Removes and returns the sections that are in range now and whose column is still loaded. Those of unloaded columns are forgotten. */
  takeInRange(isInRange: (x: number, z: number) => boolean, isLoaded: (x: number, z: number) => boolean): SkippedSection[] {
    const ready: SkippedSection[] = []
    for (const [key, section] of this.sections) {
      if (!isLoaded(section.x, section.z)) {
        this.sections.delete(key)
      } else if (isInRange(section.x, section.z)) {
        this.sections.delete(key)
        ready.push(section)
      }
    }
    return ready
  }
}
