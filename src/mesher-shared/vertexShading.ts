import type { MesherConfig } from './shared'

export type FaceDirection = readonly [number, number, number]

/** How bright a face is by the direction it looks to. */
export function getSideShading(dir: FaceDirection, shadingTheme: MesherConfig['shadingTheme'], cardinalLight: MesherConfig['cardinalLight']): number {
  if (shadingTheme === 'high-contrast') {
    return 0.8 + 0.5 * Math.max(0, 0.66 * dir[0] + 0.66 * dir[1] + 0.33 * dir[2])
  }
  if (cardinalLight === 'nether') {
    return 0.5 + Math.abs(0.1 * dir[0] + 0.4 * dir[1] + 0.3 * dir[2])
  }
  return 0.75 + 0.25 * dir[1] + 0.05 * (Math.abs(dir[2]) - 3 * Math.abs(dir[0]))
}

/** All light (0 to 15) is drawn 2 levels brighter than it is, so that nothing is black. The same as in `faces.rs`. */
export const brightened = (light: number): number => Math.min(light + 2, 15)
