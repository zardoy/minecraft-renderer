/** Matrix and format rules of VR on WebGPU, apart from any browser object so they can be tested. */

/**
 * A headset's projection matrix has the usual depth (0 near, 1 far), this renderer draws with reversed depth (1 near, 0 far):
 * z' = w - z. Without it every depth test in a headset would be the wrong way round.
 */
export function reverseDepthProjection(projection: ArrayLike<number>): number[] {
  const out = Array.from(projection)
  for (let column = 0; column < 4; column++) out[column * 4 + 2] = out[column * 4 + 3]! - out[column * 4 + 2]!
  return out
}

/** The formats to try for the headset's layer, best first: the canvas' own needs no conversion, the preferred one always exists. */
export function layerFormats(canvasFormat: string, preferred: string): string[] {
  return [...new Set([canvasFormat, preferred])]
}

export const DEFAULT_EYE_SCALE = 0.75

/** Share of the headset's own resolution per side; `value` is what the page or a setting asks for. */
export function eyeScale(value: unknown): number {
  const wanted = Number(value)
  return Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.max(wanted, 0.25), 1) : DEFAULT_EYE_SCALE
}
