/**
 * Adds a canvas element to the page.
 */
export function addCanvasToPage(): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.id = 'viewer-canvas'
  document.body.appendChild(canvas)
  return canvas
}

/** Size of the picture in CSS pixels. Not the window's: the client can turn the page to landscape on a phone held upright. */
export const getPageSize = (): { width: number; height: number } => ({ width: document.body.offsetWidth, height: document.body.offsetHeight })

/**
 * Creates a canvas for worker thread rendering.
 */
export const addCanvasForWorker = (): {
  canvas: OffscreenCanvas
  destroy: () => void
  onSizeChanged: (cb: (width: number, height: number) => void) => void
  size: { width: number; height: number }
} => {
  const canvas = addCanvasToPage()
  const transferred = canvas.transferControlToOffscreen()
  let removed = false
  let onSizeChanged = (w: number, h: number) => {}
  let oldSize = { width: 0, height: 0 }
  // reading the page's size makes the browser lay it out, so only after a resize (the client also sends one when it turns the page)
  let resized = true
  const handleResize = () => {
    resized = true
  }
  window.addEventListener('resize', handleResize, { passive: true })

  const checkSize = () => {
    if (removed) return
    if (resized) {
      resized = false
      const size = getPageSize()
      if (oldSize.width !== size.width || oldSize.height !== size.height) {
        onSizeChanged(size.width, size.height)
        oldSize = size
      }
    }
    requestAnimationFrame(checkSize)
  }
  requestAnimationFrame(checkSize)

  return {
    canvas: transferred,
    destroy() {
      removed = true
      window.removeEventListener('resize', handleResize)
      canvas.remove()
    },
    onSizeChanged(cb: (width: number, height: number) => void) {
      onSizeChanged = cb
    },
    get size() {
      return getPageSize()
    }
  }
}
