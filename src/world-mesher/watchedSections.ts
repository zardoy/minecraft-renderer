import type { SectionId } from './messages'

/** Not asked for this long: the page no longer needs the section. */
const FORGET_AFTER_MS = 5000
const LOOK_FOR_UNUSED_MS = 1000

type Watched<T> = { data?: T; revision: number; usedAt: number }

const cellIndex = (x: number, y: number, z: number) => (x & 15) + (z & 15) * 16 + (y & 15) * 256

/**
 * Light and blocks for the few places where the page itself needs them: around entities, the hand, the camera. The page has no copy of the
 * world, it asks the world worker for the sections it reads from, and gets them again whenever they change.
 *
 * A place that was not read before is unknown (`undefined`) for a moment.
 */
export class WatchedSections {
  private readonly light = new Map<SectionId, Watched<Uint8Array>>()
  private readonly blocks = new Map<SectionId, Watched<Uint16Array>>()
  private revisions = 0
  private isSendPlanned = false
  private lookedForUnusedAt = 0

  constructor(
    private readonly send: (message: { type: 'watch'; light: SectionId[]; blocks: SectionId[] }) => void,
    private readonly now: () => number = () => performance.now()
  ) {}

  /** Block light in the low half, sky light in the high half. Block coordinates have to be whole numbers. */
  getLight(x: number, y: number, z: number): number | undefined {
    const data = this.read(this.light, x, y, z).data
    return data && data[data.length === 1 ? 0 : cellIndex(x, y, z)]
  }

  /** Changes with the light of the section, 0 while it is not known. */
  getLightRevision(x: number, y: number, z: number): number {
    return this.read(this.light, x, y, z).revision
  }

  getBlockState(x: number, y: number, z: number): number | undefined {
    return this.read(this.blocks, x, y, z).data?.[cellIndex(x, y, z)]
  }

  received(section: SectionId, light: Uint8Array | undefined, blocks: Uint16Array | undefined) {
    for (const [map, data] of [
      [this.light, light],
      [this.blocks, blocks]
    ] as Array<[Map<SectionId, Watched<any>>, Uint8Array | Uint16Array | undefined]>) {
      const watched = data && map.get(section)
      if (watched) Object.assign(watched, { data, revision: ++this.revisions })
    }
  }

  forgetColumn(cx: number, cz: number) {
    for (const map of [this.light, this.blocks] as Array<Map<SectionId, Watched<unknown>>>) {
      for (const [section, watched] of map) {
        if (section.startsWith(`${cx},`) && section.endsWith(`,${cz}`)) Object.assign(watched, { data: undefined, revision: 0 })
      }
    }
  }

  /** Another world: everything has to be asked for again. */
  clear() {
    this.light.clear()
    this.blocks.clear()
  }

  private read<T>(map: Map<SectionId, Watched<T>>, x: number, y: number, z: number): Watched<T> {
    const section = `${x >> 4},${y >> 4},${z >> 4}`
    const usedAt = this.now()
    let watched = map.get(section)
    if (watched) {
      watched.usedAt = usedAt
    } else {
      watched = { revision: 0, usedAt }
      map.set(section, watched)
      this.planSend()
    }
    if (usedAt - this.lookedForUnusedAt > LOOK_FOR_UNUSED_MS) this.dropUnused(usedAt)
    return watched
  }

  private dropUnused(now: number) {
    this.lookedForUnusedAt = now
    for (const map of [this.light, this.blocks] as Array<Map<SectionId, Watched<unknown>>>) {
      for (const [section, { usedAt }] of map) {
        if (now - usedAt < FORGET_AFTER_MS) continue
        map.delete(section)
        this.planSend()
      }
    }
  }

  /** All sections that are asked for in one frame go into one message. */
  private planSend() {
    if (this.isSendPlanned) return
    this.isSendPlanned = true
    queueMicrotask(() => {
      this.isSendPlanned = false
      this.send({ type: 'watch', light: [...this.light.keys()], blocks: [...this.blocks.keys()] })
    })
  }
}
