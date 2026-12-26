import type * as THREE from 'three/webgpu'
import { cameraPosition, float, fog, length, positionWorld, reference, renderGroup, select, smoothstep } from 'three/tsl'
import { node } from './tslCompat'

/** The TSL twin of `fogDistance` in `fogDistance.ts`: sideways in the air, every direction under water (`near` is 0). */
export const fogDistanceTsl = (offset: any, near: any): any => select(near.greaterThan(float(0)), length(offset.xz), length(offset))

/** Fog for three's own materials (entities, sky planes), in place of three's fog by view depth. Follows the values of `sceneFog`. */
export function createSceneFogNode(sceneFog: THREE.Fog): any {
  // renderGroup: three updates it every frame; the uniforms of an object only when the object itself changes
  const value = (name: 'near' | 'far' | 'color', type: 'float' | 'color') => node(reference(name, type, sceneFog)).setGroup(renderGroup)
  const near = value('near', 'float')
  const far = value('far', 'float')
  const distance = fogDistanceTsl(node(positionWorld).sub(cameraPosition), near)
  return fog(value('color', 'color'), node(smoothstep(near, far, distance)))
}
