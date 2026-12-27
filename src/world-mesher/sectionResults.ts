import type { MesherGeometryOutput } from '../mesher-shared/shared'

/** A finished section. `geometry`: missing when there is nothing to draw, 'failed' when what is shown has to stay. */
export type SectionResult = {
  sx: number
  sy: number
  sz: number
  revision: number
  group: number
  groupSize: number
  geometry?: MesherGeometryOutput | 'failed'
}

type Group = { size: number; results: SectionResult[]; timer: ReturnType<typeof setTimeout> }

/** A group that is not complete after this time is shown anyway: a hole for a moment is better than a block that does not break. */
export const GROUP_TIMEOUT_MS = 500

/**
 * Decides which results are shown and when, for one world:
 *
 * - The newest revision of a section wins, whatever order the results arrive in.
 * - Results of one group are shown together: what changed together never shows a hole between two sections.
 * - Results of chunks that were unloaded are thrown away.
 */
export class SectionResults {
  /** Revision of the newest result per section, shown or waiting for its group. */
  private readonly newest = new Map<string, number>()
  private readonly groups = new Map<number, Group>()
  /** Groups that were shown without waiting any longer. What comes late is shown at once. */
  private readonly givenUp = new Set<number>()

  constructor(
    private readonly host: {
      isLoaded: (sx: number, sz: number) => boolean
      show: (results: SectionResult[]) => void
    }
  ) {}

  add(result: SectionResult) {
    const { group, groupSize } = result
    if (group === 0 || this.givenUp.has(group)) {
      this.show([result])
      return
    }
    let waiting = this.groups.get(group)
    if (!waiting) {
      waiting = { size: groupSize, results: [], timer: setTimeout(() => this.giveUp(group), GROUP_TIMEOUT_MS) }
      this.groups.set(group, waiting)
    }
    waiting.results.push(result)
    if (waiting.results.length < waiting.size) return
    this.close(group, waiting)
    this.show(waiting.results)
  }

  /** The chunk is gone. If it is loaded again its sections start with a new revision, but older results may still be on their way. */
  forgetColumn(sx: number, sz: number, lowest: number, highest: number) {
    for (let sy = lowest; sy <= highest; sy++) this.newest.delete(`${sx},${sy},${sz}`)
  }

  clear() {
    for (const [id, group] of this.groups) this.close(id, group)
    this.newest.clear()
    this.givenUp.clear()
  }

  private giveUp(id: number) {
    const group = this.groups.get(id)!
    console.warn(`[renderer] only ${group.results.length} of ${group.size} sections of a block change were there after ${GROUP_TIMEOUT_MS} ms`)
    this.close(id, group)
    this.givenUp.add(id)
    this.show(group.results)
  }

  private close(id: number, group: Group) {
    clearTimeout(group.timer)
    this.groups.delete(id)
  }

  private show(results: SectionResult[]) {
    const news = results.filter(({ sx, sy, sz, revision }) => {
      if (!this.host.isLoaded(sx, sz)) return false
      const key = `${sx},${sy},${sz}`
      if (revision <= (this.newest.get(key) ?? 0)) return false
      this.newest.set(key, revision)
      return true
    })
    if (news.length > 0) this.host.show(news)
  }
}
