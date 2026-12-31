/**
 * The surface of water seen from above: smooth waves instead of the texture of the game, the sky and the sun in them, and less of the
 * ground the deeper it is. Everything comes
 * from the position, the time and the depth the mesher counted, nothing is read back from the frame. So it costs the same with
 * antialiasing and in VR, and the tile based GPUs of phones do not have to stop in the middle of the picture.
 */

import { clamp, cos, dot, exp, float, fwidth, length, max, mix, normalize, pow, reflect, sin, smoothstep, vec2, vec3, vec4 } from 'three/tsl'

import { SWAY_PERIOD, SWAY_TIME_PERIOD } from '../../three/shaders/foliageSwayGlsl'
import type { BlockEffectUniforms } from '../blockEffectsGPU'
import { node } from './tslCompat'

const SPACE = (Math.PI * 2) / SWAY_PERIOD
const TIME = (Math.PI * 2) / SWAY_TIME_PERIOD

/**
 * Whole cycles per `SWAY_PERIOD` blocks along x and z, whole cycles per `SWAY_TIME_PERIOD`, slope. Six blocks long to less than half a block,
 * the short ones faster for their length like real ones.
 */
const WAVES = [
  [9, 4, 170, 0.045],
  [-7, 12, 205, 0.045],
  [17, -11, 246, 0.045],
  [-21, -19, 291, 0.045],
  [37, 13, 342, 0.045],
  [-31, 47, 412, 0.045],
  [71, -38, 492, 0.045],
  [-59, -88, 566, 0.04],
  [127, 49, 640, 0.035]
] as const
/** The colour of the game's texture without its pixels. */
export const WATER_BRIGHTNESS = 0.69
/** Of the first two waves, in blocks. They also move the corners. */
const HEIGHT = 0.022

/** From this many blocks on the waves are half as steep, or else far water is restless. */
const CALM_AT = 45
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
  const bend = node(sin(phaseOf(WAVES[0], place, u.swayTime)))
    .add(sin(phaseOf(WAVES[1], place, u.swayTime)))
    .toVar()
  const pixel = node(fwidth(place)).toVar()
  const pixelSize = max(pixel.x, pixel.y).toVar()
  for (const [index, wave] of WAVES.entries()) {
    const [x, z, , steepness] = wave
    const cycles = Math.hypot(x, z)
    const size = steepness / cycles
    // a wave with less than three pixels would only flicker
    const visible = float(1).sub(smoothstep(0.15, 0.35, pixelSize.mul(cycles / SWAY_PERIOD)))
    slope = slope.add(
      vec2(x * size, z * size)
        .mul(cos(phaseOf(wave, place, u.swayTime).add(bend.mul(index < 2 ? 0.5 : 1.3))))
        .mul(visible)
    )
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
export const waterSurface = ({ place, ...pixel }: WaterPixel, u: BlockEffectUniforms): any =>
  surfaceWith(waveNormal(place, length(pixel.offset), u).toVar(), pixel, u)

/** Colour of water so far away that its waves cannot be seen. The same on a whole face, so a corner can do it for all of its pixels. */
export const farWaterSurface = (corner: Pick<WaterPixel, 'lit' | 'depth' | 'offset' | 'sky'>, u: BlockEffectUniforms): any =>
  surfaceWith(vec3(0, 1, 0), { ...corner, sun: float(0) }, u).rgb

const surfaceWith = (normal: any, { lit, depth, offset, sky, sun }: Omit<WaterPixel, 'place'>, u: BlockEffectUniforms): any => {
  const view = node(offset).div(length(offset)).toVar()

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
