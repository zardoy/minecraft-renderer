import type { GraphicsBackend } from '../graphicsBackend/types'

const OVERLAY_REFRESH_MS = 250

type DebugOverlay = ReturnType<NonNullable<GraphicsBackend['getDebugOverlay']>>

/**
 * F3 lines of a renderer in a worker. The overlay is read synchronously while it is open: this answers with the worker's last reply and
 * asks for the next one.
 */
export function createOverlayReader(request: () => PromiseLike<DebugOverlay>, now = () => performance.now()): () => DebugOverlay {
  let latest: DebugOverlay = {}
  let askedAt = Number.NEGATIVE_INFINITY
  let waiting = false
  return () => {
    if (!waiting && now() - askedAt >= OVERLAY_REFRESH_MS) {
      waiting = true
      askedAt = now()
      request().then(overlay => {
        latest = overlay
        waiting = false
      })
    }
    return latest
  }
}
