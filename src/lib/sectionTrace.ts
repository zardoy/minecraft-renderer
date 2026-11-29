/**
 * Opt-in per-section trace of the meshing pipeline: every dirty request, geometry message (shown or dropped, and why), `sectionFinished`
 * reply, covering-remesh decision and dropped remesh request of a section, newest last. Off unless turned on, so the cost when it is off is
 * one property read at each call site. Turn it on with `?sectiontrace=1` in the page URL (main-thread renderer) or
 * `backendMethods.setSectionTrace(true)` (also works for the off-thread renderer, where the renderer does not see the page URL). Read it with
 * `backendMethods.getSectionsDebugState()`; `scripts/debug/section-hole-watcher.js` shows how to find sections that stay empty.
 */
export type SectionTraceEvent = { t: number; e: string } & Record<string, unknown>

/** Events kept per section: enough to see one section's last few meshes without growing for the whole session. */
export const SECTION_TRACE_LENGTH = 24

export const sectionTrace = {
  enabled: typeof location !== 'undefined' && new URLSearchParams(location.search).get('sectiontrace') === '1'
}

const events = new Map<string, SectionTraceEvent[]>()

/** Call sites guard with `if (sectionTrace.enabled)` so the event object is not built while the trace is off. */
export const traceSection = (key: string, event: Record<string, unknown> & { e: string }) => {
  if (!sectionTrace.enabled) return
  let list = events.get(key)
  if (!list) {
    list = []
    events.set(key, list)
  }
  list.push({ t: Math.round(performance.now()), ...event })
  if (list.length > SECTION_TRACE_LENGTH) list.shift()
}

export const setSectionTraceEnabled = (enabled: boolean) => {
  sectionTrace.enabled = enabled
  if (!enabled) events.clear()
}

export const getSectionTrace = (): Record<string, SectionTraceEvent[]> => Object.fromEntries(events)
