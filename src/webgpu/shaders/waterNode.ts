/**
 * The surface of water seen from above: small waves, the sky and the sun in it, and less of the ground the deeper it is. Everything comes
 * from the position, the time and the depth the mesher counted, nothing is read back from the frame. So it costs the same with
 * antialiasing and in VR, and the tile based GPUs of phones do not have to stop in the middle of the picture.
 */

import { clamp, cos, dot, exp, float, floor, length, max, mix, normalize, pow, reflect, sin, smoothstep, vec2, vec3, vec4 } from 'three/tsl'

import { SWAY_PERIOD, SWAY_TIME_PERIOD } from '../../three/shaders/foliageSwayGlsl'
import type { BlockEffectUniforms } from '../blockEffectsGPU'
import { node } from './tslCompat'

const SPACE = (Math.PI * 2) / SWAY_PERIOD
const TIME = (Math.PI * 2) / SWAY_TIME_PERIOD

/**
 * Whole cycles per `SWAY_PERIOD` blocks along x and z, whole cycles per `SWAY_TIME_PERIOD`, slope. Six blocks long to a bit more than one, the
 * short ones faster for their length like real ones.
 */
const WAVES = [
  [9, 4, 170, 0.045],
  [-7, 12, 205, 0.045],
  [17, -11, 246, 0.045],
  [-21, -19, 291, 0.045],
  [37, 13, 342, 0.04],
  [-31, 47, 412, 0.035]
] as const
/** Of the first two waves, in blocks. They also move the corners. */
const HEIGHT = 0.022

/** From this many blocks on the waves are half as steep: they get smaller than a pixel and would only flicker. */
const CALM_AT = 28
/** Reflected at most, else flat water far away is a mirror without a colour of its own. */
const MOST_REFLECTED = 0.72
/** How clear it is: what hides the ground and how fast that gets more, per block. */
const CLARITY = { shallow: 0.42, deep: 0.96, perBlock: 0.2 }
/** How dark deep water gets, and how fast. */
const DARKNESS = { deep: 0.5, perBlock: 0.14 }

const phaseOf = ([x, z, cycles]: (typeof WAVES)[number], place: any, time: any): any =>
  place.x
    .mul(x)
    .add(place.y.mul(z))
    .mul(SPACE)
    .add(time.mul(TIME * cycles))

/** How far the waves lift a corner of the surface. `place`: x and z, modulo `SWAY_PERIOD` or not. */
export const waveHeight = (place: any, u: BlockEffectUniforms): any =>
  node(sin(phaseOf(WAVES[0], place, u.swayTime)))
    .add(sin(phaseOf(WAVES[1], place, u.swayTime)))
    .mul(HEIGHT)

const waveNormal = (place: any, distance: any, u: BlockEffectUniforms): any => {
  let slope: any = vec2(0)
  // the long waves bend the short ones, else they make a regular pattern
  const bend = node(sin(phaseOf(WAVES[0], place, u.swayTime))).toVar()
  for (const wave of WAVES) {
    const [x, z, , steepness] = wave
    const size = steepness / Math.hypot(x, z)
    slope = slope.add(vec2(x * size, z * size).mul(cos(phaseOf(wave, place, u.swayTime).add(bend))))
  }
  const calm = float(1).div(float(1).add(node(distance).div(CALM_AT)))
  slope = slope.mul(calm)
  return normalize(vec3(slope.x.negate(), 1, slope.y.negate()))
}

export type WaterPixel = {
  /** Colour with light on it, without the darkness of the depth. */
  lit: any
  /** Blocks of water below. */
  depth: any
  /** From the eye. */
  offset: any
  /** x and z, modulo `SWAY_PERIOD` or not. */
  place: any
  /** 0 to 1, without the time of day: what is under a roof does not reflect the sky. */
  sky: any
  /** 1 where the sun gets to it. */
  sun: any
}

/** Colour and alpha. */
export const waterSurface = ({ lit, depth, offset, place, sky, sun }: WaterPixel, u: BlockEffectUniforms): any => {
  const distance = length(offset).toVar()
  const view = node(offset).div(distance).toVar()
  // in the size of the texture's pixels, like everything else in this world
  const normal = waveNormal(floor(node(place).mul(16)).add(0.5).div(16), distance, u).toVar()

  // looking at it flat, the way through the water is longer
  const way = node(depth).div(max(view.y.negate(), 0.35))
  const clear = node(exp(way.mul(-CLARITY.perBlock)))
  const alpha = mix(float(CLARITY.deep), float(CLARITY.shallow), clear)
  const body = node(lit).mul(mix(float(DARKNESS.deep), float(1), exp(node(depth).mul(-DARKNESS.perBlock))))

  const underSky = smoothstep(0.35, 0.9, sky).toVar()
  const facing = clamp(node(dot(view, normal)).negate(), 0, 1)
  const reflected = float(0.02)
    .add(node(pow(float(1).sub(facing), 5)).mul(0.98))
    .min(MOST_REFLECTED)
    .mul(underSky)
    .toVar()
  const towards = node(reflect(view, normal)).toVar()
  const skyThere = mix(u.skyHorizon, u.skyZenith, smoothstep(0, 0.7, towards.y))
  const glint = node(pow(clamp(dot(towards, u.glintDirection), 0, 1), 220))
    .mul(underSky)
    .mul(sun)

  // what is reflected hides the ground as well
  const both = float(1)
    .sub(float(1).sub(alpha).mul(float(1).sub(reflected)))
    .toVar()
  const color = mix(body.mul(alpha), skyThere, reflected).div(both).add(node(u.glintColor).mul(glint))
  return vec4(color, both)
}
