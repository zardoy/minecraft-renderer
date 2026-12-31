/**
 * The surface of water seen from above: smooth waves instead of the texture of the game, the sky and the sun in them, and less of the
 * ground the deeper it is. Everything comes
 * from the position, the time and the depth the mesher counted, nothing is read back from the frame. So it costs the same with
 * antialiasing and in VR, and the tile based GPUs of phones do not have to stop in the middle of the picture.
 */

import { clamp, cos, dFdx, dFdy, dot, exp, float, length, max, mix, normalize, pow, reflect, sin, smoothstep, vec2, vec3, vec4 } from 'three/tsl'

import { SWAY_PERIOD, SWAY_TIME_PERIOD } from '../../three/shaders/foliageSwayGlsl'
import type { BlockEffectUniforms } from '../blockEffectsGPU'
import { node } from './tslCompat'

const SPACE = (Math.PI * 2) / SWAY_PERIOD
const TIME = (Math.PI * 2) / SWAY_TIME_PERIOD

/** Whole cycles per `SWAY_PERIOD` blocks along x and z, whole cycles per `SWAY_TIME_PERIOD`. */
type Wave = readonly [x: number, z: number, time: number]

/** The long ones, they also move the corners. */
const SWELL: readonly Wave[] = [
  [9, 4, 170],
  [-7, 12, 205]
]
/** Of each of them, in blocks. */
const HEIGHT = 0.022

/** How much a wave pulls the others along. */
const DRAG = 0.5

/**
 * The waves in the light, from nine blocks long to less than half a block. The way they are added up is from "Very fast procedural ocean" by
 * afl_ext (https://www.shadertoy.com/view/MdXyzX, copyright afl_ext, MIT License): `exp(sin(x) - 1)` has sharp crests and flat troughs, and every wave
 * pulls the place at which the next ones are looked up along with it. New here: they repeat, so that the numbers stay small, and the
 * slope is added up directly instead of looking the height up three times.
 */
const RIPPLES = Array.from({ length: 10 }, (_, index) => {
  const blocks = 9 / 1.41 ** index
  // most of them go roughly the same way, else there are no crests to follow with the eye
  const angle = 0.5 + Math.sin(index * 12.9898 + 1) * 1.25
  const cycles = SWAY_PERIOD / blocks
  const wave: Wave = [Math.round(Math.cos(angle) * cycles), Math.round(Math.sin(angle) * cycles), Math.round(150 * Math.sqrt(9 / blocks))]
  const long = Math.hypot(wave[0], wave[1])
  return { wave, direction: [wave[0] / long, wave[1] / long] as const, pull: (DRAG * blocks) / (Math.PI * 2) }
})
/** Slope of one of them. */
const STEEPNESS = 0.215
/** Mean of the square of `exp(sin(x) - 1) * cos(x)`. */
const MEAN_SQUARE = 0.12
/** The surface is never smoother than this (mean square slope), else the sun in it is smaller than a pixel. */
const SMOOTHEST = 0.0007

/** The colour of the game's texture without its pixels. */
export const WATER_BRIGHTNESS = 0.69
/** What water in most biomes looks like, `lit` in full light: the colours below are for it, other biomes shift them. */
const USUAL = [0.247 * WATER_BRIGHTNESS, 0.463 * WATER_BRIGHTNESS, 0.894 * WATER_BRIGHTNESS] as const
const SHALLOW = [0.08, 0.56, 0.62] as const
const DEEP = [0.025, 0.09, 0.19] as const
/** How fast the one turns into the other, per block. */
const TURNS_DEEP = 0.32
/** Reflected at most, else flat water far away is a mirror without a colour of its own. */
const MOST_REFLECTED = 0.75
/** How much it hides of the ground and how fast that gets more, per block. */
const CLARITY = { shallow: 0.46, deep: 0.98, perBlock: 0.3 }
/** Of the sun in a surface that is as smooth as it gets, 1 is white on the screen. */
const SUN = 7

const phaseOf = ([x, z, cycles]: Wave, place: any, time: any): any =>
  place.x
    .mul(x)
    .add(place.y.mul(z))
    .mul(SPACE)
    .add(time.mul(TIME * cycles))

/** How far the waves lift a corner of the surface. `place`: x and z, modulo `SWAY_PERIOD` or not. */
export const waveHeight = (place: any, u: BlockEffectUniforms): any =>
  node(sin(phaseOf(SWELL[0]!, place, u.swayTime)))
    .add(sin(phaseOf(SWELL[1]!, place, u.swayTime)))
    .mul(HEIGHT)

/** The normal, and how rough the surface is within the pixel (mean square slope of the waves that are too small to be seen). */
const ripples = (place: any, u: BlockEffectUniforms) => {
  const at = node(place).toVar()
  // of the place before it is pulled around: how far apart two pixels are
  const [right, down] = [node(dFdx(place)).toVar(), node(dFdy(place)).toVar()]
  let slope: any = vec2(0)
  let rough: any = float(SMOOTHEST)
  for (const { wave, direction, pull } of RIPPLES) {
    const towards = vec2(...direction)
    const cyclesPerPixel = node(dot(vec2(wave[0], wave[1]), right))
      .abs()
      .add(node(dot(vec2(wave[0], wave[1]), down)).abs())
      .div(SWAY_PERIOD)
    // a wave with less than three pixels would only flicker
    const seen = float(1)
      .sub(smoothstep(0.15, 0.4, cyclesPerPixel))
      .toVar()
    const phase = node(phaseOf(wave, at, u.swayTime)).toVar()
    const rise = node(exp(node(sin(phase)).sub(1)))
      .mul(cos(phase))
      .toVar()
    slope = slope.add(towards.mul(rise.mul(seen).mul(STEEPNESS)))
    rough = rough.add(
      float(1)
        .sub(seen)
        .mul(STEEPNESS * STEEPNESS * MEAN_SQUARE)
    )
    at.subAssign(towards.mul(rise.mul(pull)))
  }
  const all = node(slope).toVar()
  return { normal: normalize(vec3(all.x.negate(), 1, all.y.negate())).toVar(), rough: node(rough).toVar() }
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
export const waterSurface = ({ place, sun, ...pixel }: WaterPixel, u: BlockEffectUniforms): any => {
  const { normal, rough } = ripples(place, u)
  const { color, alpha, towards, underSky } = surfaceWith(normal, pixel, u)

  // What the sun leaves on waves of this roughness. The smaller the spot on a wave the brighter it is, so far away it is a wide band.
  const sharpness = float(0.25).div(rough).toVar()
  const closeness = node(dot(towards, u.glintDirection)).sub(1).toVar()
  const spot = node(exp(closeness.mul(sharpness))).mul(sharpness.mul(SMOOTHEST * 4 * SUN))
  // around it the sky is brighter
  const glow = node(exp(closeness.mul(9))).mul(0.22)
  const light = spot.add(glow).mul(underSky).mul(sun).toVar()
  // mixed and not added: on top of the blue it would be white
  const covers = float(1)
    .sub(exp(light.mul(u.glintStrength).negate()))
    .toVar()
  const hot = mix(u.glintColor, vec3(1, 0.96, 0.86), covers.mul(covers).mul(covers).mul(0.55))
  const both = float(1)
    .sub(float(1).sub(alpha).mul(float(1).sub(covers)))
    .toVar()
  return vec4(node(mix(color.mul(alpha), hot, covers)).div(both), both)
}

/** Colour of water so far away that its waves cannot be seen. The same on a whole face, so a corner can do it for all of its pixels. */
export const farWaterSurface = (corner: Pick<WaterPixel, 'lit' | 'depth' | 'offset' | 'sky'>, u: BlockEffectUniforms): any =>
  surfaceWith(vec3(0, 1, 0), corner, u).color

/** The water and the sky in it, without the sun. */
const surfaceWith = (normal: any, { lit, depth, offset, sky }: Omit<WaterPixel, 'place' | 'sun'>, u: BlockEffectUniforms) => {
  const view = node(offset).div(length(offset)).toVar()

  // looking at it flat, the way through the water is longer
  const way = node(depth).div(max(view.y.negate(), 0.35)).toVar()
  const hides = mix(float(CLARITY.deep), float(CLARITY.shallow), exp(way.mul(-CLARITY.perBlock)))
  const body = mix(vec3(...DEEP), vec3(...SHALLOW), exp(way.mul(-TURNS_DEEP))).mul(node(lit).div(vec3(...USUAL)))

  const underSky = smoothstep(0.35, 0.9, sky).toVar()
  const facing = clamp(node(dot(view, normal)).negate(), 0, 1)
  const reflected = float(0.02)
    .add(node(pow(float(1).sub(facing), 5)).mul(0.98))
    .min(MOST_REFLECTED)
    .mul(underSky)
    .toVar()
  const towards = node(reflect(view, normal)).toVar()
  // steep waves close to the eye show other waves instead of the sky
  const skyThere = mix(u.skyHorizon, u.skyZenith, smoothstep(0, 0.6, towards.y)).mul(mix(float(0.45), float(1.12), smoothstep(-0.2, 0.12, towards.y)))

  // what is reflected hides the ground as well
  const alpha = float(1)
    .sub(float(1).sub(hides).mul(float(1).sub(reflected)))
    .toVar()
  const color = node(mix(body.mul(hides), skyThere, reflected))
    .div(alpha)
    .toVar()
  return { color, alpha, towards, underSky }
}
