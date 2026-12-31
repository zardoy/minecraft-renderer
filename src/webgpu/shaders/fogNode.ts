import type * as THREE from 'three/webgpu'
import {
  atan,
  cameraPosition,
  float,
  floor,
  fog,
  int,
  length,
  mix,
  positionWorld,
  reference,
  renderGroup,
  select,
  smoothstep,
  uniform,
  uniformArray
} from 'three/tsl'
import { LAND_DIRECTIONS } from '../farLand/landDirections'
import { node } from './tslCompat'

/** The fog can end nearer in some directions, see `landDirections.ts`. One for all materials. */
export type FogDirections = ReturnType<typeof createFogDirections>

export const createFogDirections = () => ({
  /** 1 while it does. */
  differ: uniform(0).setGroup(renderGroup),
  /** How many times nearer than the fog's `far` it ends, by direction. */
  nearer: node(
    uniformArray(
      Array.from({ length: LAND_DIRECTIONS }, () => 1),
      'float'
    )
  ).setGroup(renderGroup) as { array: number[]; element: (index: any) => any }
})

/** Mixed between the middles of two directions. */
const nearerIn = (offset: any, { nearer }: FogDirections): any => {
  const place = node(atan(offset.z, offset.x))
    .div(Math.PI * 2)
    .add(1)
    .mul(LAND_DIRECTIONS)
    .sub(0.5)
    .toVar()
  const first = int(floor(place)).toVar()
  const at = (index: any) => nearer.element(index.bitAnd(int(LAND_DIRECTIONS - 1)))
  return mix(at(first), at(first.add(int(1))), place.sub(floor(place)))
}

/**
 * The TSL twin of `fogDistance` in `fogDistance.ts`: sideways in the air, every direction under water (`near` is 0). Instead of an own end
 * for the fog of a direction, what is in it counts as farther away.
 */
export const fogDistanceTsl = (offset: any, near: any, directions: FogDirections): any => {
  const sideways = select(directions.differ.greaterThan(0.5), node(length(offset.xz)).mul(nearerIn(offset, directions)), length(offset.xz))
  return select(near.greaterThan(float(0)), sideways, length(offset))
}

/** Fog for three's own materials (entities, sky planes), in place of three's fog by view depth. Follows the values of `sceneFog`. */
export function createSceneFogNode(sceneFog: THREE.Fog, directions: FogDirections): any {
  // renderGroup: three updates it every frame; the uniforms of an object only when the object itself changes
  const value = (name: 'near' | 'far' | 'color', type: 'float' | 'color') => node(reference(name, type, sceneFog)).setGroup(renderGroup)
  const near = value('near', 'float')
  const far = value('far', 'float')
  const offset = node(positionWorld).sub(cameraPosition)
  // the sky looks the same in every direction
  const isSky = node(uniform(0)).onObjectUpdate(({ object }: { object: THREE.Object3D }) => (object.userData.isSky ? 1 : 0))
  const distance = select(isSky.greaterThan(0.5).and(near.greaterThan(float(0))), length(offset.xz), fogDistanceTsl(offset, near, directions))
  return fog(value('color', 'color'), node(smoothstep(near, far, distance)))
}
