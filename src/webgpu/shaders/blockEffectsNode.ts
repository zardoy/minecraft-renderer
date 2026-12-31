/** TSL twins of the optional parts of the WebGL block shaders (`foliageSwayGlsl`, `colorGrading`, `blockEmissionGlsl`, `sunShadowGlsl`). */

import {
  If,
  abs,
  clamp,
  cos,
  cross,
  dFdx,
  dFdy,
  dot,
  float,
  fract,
  int,
  length,
  max,
  min,
  mix,
  normalize,
  screenCoordinate,
  select,
  sin,
  smoothstep,
  step,
  texture,
  vec2,
  vec3,
  vec4
} from 'three/tsl'

import { EMISSION_SCALE } from '../../three/shaders/blockEmissionGlsl'
import { LEAF_AMPLITUDE, SWAY_AMPLITUDE, SWAY_PERIOD, SWAY_TIME_PERIOD } from '../../three/shaders/foliageSwayGlsl'
import { SHADOWED_SKY_LIGHT, SOFT_DISK } from '../../three/shaders/sunShadowGlsl'
import type { BlockEffectsGPU, BlockEffectUniforms } from '../blockEffectsGPU'
import { ivec2n, node } from './tslCompat'

const SPACE = (Math.PI * 2) / SWAY_PERIOD
const TIME = (Math.PI * 2) / SWAY_TIME_PERIOD
const LUMA = vec3(0.2126, 0.7152, 0.0722)

/** Interleaved gradient noise of the pixel: breaks up banding without a texture. */
export const pixelNoise = (): any => fract(float(52.9829189).mul(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715)))))

function windOffset(p: any, time: any): any {
  const wave = (cycles: number, phase: any) => sin(time.mul(TIME * cycles).add(phase.mul(SPACE)))
  const gust = wave(40, p.x.add(p.z.mul(2)))
    .mul(0.4)
    .add(0.6)
  const a = wave(480, p.x.mul(5).add(p.z.mul(3)).add(p.y.mul(2)))
  const b = wave(690, p.x.mul(-3).add(p.z.mul(4)).add(p.y))
  const c = wave(1130, p.x.mul(7).sub(p.z.mul(6)))
  return vec2(a.mul(0.8).add(c.mul(0.2)), b.mul(0.7).add(c.mul(0.3))).mul(gust)
}

/** Plants. `level`: 0 anchored, 1 or 2 how far up; `sectionPos`: position relative to the camera's section origin. */
export function plantSway(level: any, sectionPos: any, u: BlockEffectUniforms): any {
  const wind = windOffset(sectionPos.add(u.swayOriginMod), u.swayTime).mul(float(level).mul(SWAY_AMPLITUDE))
  return vec3(wind.x, 0, wind.y)
}

/** Leaf blocks move as a whole; other cube textures (by their tile flag) stay. */
export function leafSway(texIndex: any, sectionPos: any, fx: BlockEffectsGPU): any {
  const { tileFlags } = fx
  if (!tileFlags) return vec3(0)
  const { width } = tileFlags.image as { width: number }
  const leaves = node(texture(tileFlags).load(ivec2n(texIndex.mod(int(width)), texIndex.div(int(width))))).r
  const p = sectionPos.add(fx.uniforms.swayOriginMod).toVar()
  const wind = windOffset(p, fx.uniforms.swayTime).mul(LEAF_AMPLITUDE).toVar()
  const bob = sin(p.x.add(p.z).mul(SPACE * 9))
  return vec3(wind.x, wind.y.mul(bob).mul(0.5), wind.y).mul(leaves)
}

/** Of the lit colour, before fog. */
export function colorGrade(input: any, u: BlockEffectUniforms): any {
  const tinted = input.mul(u.gradeTint).toVar()
  const x = tinted.mul(u.gradeExposure).toVar()
  const filmic = clamp(x.mul(x.mul(2.51).add(0.03)).div(x.mul(x.mul(2.43).add(0.59)).add(0.14)), 0, 1)
  const mixed = node(mix(tinted, filmic, u.gradeFilmic)).toVar()
  const luma = dot(mixed, LUMA).toVar()
  const saturated = node(mix(vec3(luma), mixed, u.gradeSaturation))
  const contrasted = saturated.sub(0.5).mul(u.gradeContrast).add(0.5)
  const tone = smoothstep(0, 1, luma).toVar()
  return clamp(contrasted.add(u.gradeShadowTint.mul(float(1).sub(tone))).mul(mix(vec3(1), u.gradeHighlightTint, tone)), 0, 1)
}

/** Alpha of an opaque block pixel: below 1 where a light source glows. `cell`: atlas tile, `texel`: its tinted colour. */
export function emissionAlpha(cell: any, texel: any, fx: BlockEffectsGPU): any {
  if (!fx.tileFlags) return float(1)
  const emissive = node(texture(fx.tileFlags).load(cell)).g
  // only the bright texels: the flame of a torch, not its stick
  const bright = smoothstep(0.35, 0.85, max(texel.r, max(texel.g, texel.b)))
  return float(1).sub(emissive.mul(bright).mul(EMISSION_SCALE))
}

/** Block light of a vertex (0 to 1) with that of what somebody holds, see `heldLights.ts`. `offset`: from the eye. */
export const withHeldLight = (blockLight: any, offset: any, fx: BlockEffectsGPU | undefined): any => {
  if (!fx?.switches.heldLight) return blockLight
  const lights = fx.uniforms.heldLights as any[]
  const level = float(blockLight).toVar()
  If(lights[0].w.greaterThan(0), () => {
    for (const light of lights) level.assign(max(level, min(light.w.sub(length(node(offset).sub(light.xyz))).div(15), 1)))
  })
  return level
}

/** Shadow map place of a vertex; `normal` moves it off the surface (0 where only the pixel shader knows the normal). */
export const shadowCoord = (sectionPos: any, normal: any, u: BlockEffectUniforms): any =>
  node(u.shadowMatrix).mul(vec4(node(sectionPos).add(normal.mul(u.shadowNormalOffset)), 1)).xyz

/**
 * Sky light of a pixel with the sun's shadow on it. No branches: derivatives and compare lookups need uniform control flow.
 *
 * The map is drawn with reversed depth like everything on this renderer (1 = nearest to the sun), `coord.z` is not reversed.
 */
function shadowedSkyLight(sky: any, coord: any, distance: any, facingSun: any, fx: BlockEffectsGPU): any {
  const u = fx.uniforms
  const soft = fx.switches.sunShadows === 'soft'
  const texel = u.shadowParams.y

  // how much depth changes per shadow texel over this surface: with the sun low, surfaces must not shade themselves
  const dx = node(dFdx(coord)).toVar()
  const dy = node(dFdy(coord)).toVar()
  const det = dx.x.mul(dy.y).sub(dx.y.mul(dy.x)).toVar()
  const safeDet = select(abs(det).greaterThan(1e-14), det, float(1))
  const slope = vec2(dy.y.mul(dx.z).sub(dx.y.mul(dy.z)), dx.x.mul(dy.z).sub(dy.x.mul(dx.z))).div(safeDet)
  const slopeSum = select(abs(det).greaterThan(1e-14), abs(slope.x).add(abs(slope.y)), float(0))
  const slopeBias = min(slopeSum.mul(texel).mul(soft ? SOFT_TEXELS : 1), u.shadowBias.y)
  const reference = float(1).sub(coord.z.sub(u.shadowBias.x).sub(slopeBias)).toVar()
  const tap = (offset: any): any => texture(fx.shadowMap!, coord.xy.add(offset)).compare(reference)

  let lit: any = float(0)
  if (soft) {
    const angle = pixelNoise()
      .mul(Math.PI * 2)
      .toVar()
    const s = sin(angle).mul(texel).mul(SOFT_TEXELS).toVar()
    const c = cos(angle).mul(texel).mul(SOFT_TEXELS).toVar()
    for (const [x, y] of SOFT_DISK) lit = lit.add(tap(vec2(c.mul(x!).sub(s.mul(y!)), s.mul(x!).add(c.mul(y!)))))
    lit = lit.div(SOFT_DISK.length)
  } else {
    // four 2x2 lookups half a texel apart: a 3x3 tent
    for (const [x, y] of [
      [-0.5, -0.5],
      [0.5, -0.5],
      [-0.5, 0.5],
      [0.5, 0.5]
    ]) {
      lit = lit.add(tap(vec2(x!, y!).mul(texel)))
    }
    lit = lit.div(4)
  }

  const inMap = coord.x.greaterThan(0).and(coord.x.lessThan(1)).and(coord.y.greaterThan(0)).and(coord.y.lessThan(1)).and(coord.z.lessThan(1))
  const strength = u.shadowParams.x.mul(float(1).sub(smoothstep(u.shadowParams.z, u.shadowParams.w, distance)))
  // faces turned away from the sun are in their own shadow, whatever the map says
  const amount = max(float(1).sub(lit), float(1).sub(facingSun)).mul(strength)
  return sky.mul(mix(float(1), float(SHADOWED_SKY_LIGHT), select(inMap, amount, float(0))))
}

/** Radius of the soft filter in shadow texels. */
const SOFT_TEXELS = 2.5

/** 0 turned away from the sun .. 1 towards it. The sun's path is the XY plane: north and south faces stay half lit all day. */
export const facingSun = (normal: any, u: BlockEffectUniforms): any => smoothstep(-0.15, 0.15, dot(normal, u.sunDirection))

export const cubeSkyLight = (sky: any, coord: any, distance: any, facing: any, fx: BlockEffectsGPU): any =>
  shadowedSkyLight(sky, node(coord).toVar(), distance, facing, fx)

/**
 * Quads carry no normal: it comes from the derivatives of the camera-relative position, turned towards the camera. Block faces are
 * then treated like cubes; diagonal plant quads always count as facing the sun, so they do not darken when seen against the light.
 */
export function quadSkyLight(sky: any, coord: any, relativePos: any, fx: BlockEffectsGPU): any {
  const u = fx.uniforms
  const raw = node(cross(node(dFdx(relativePos)), node(dFdy(relativePos)))).toVar()
  const unit = node(select(length(raw).greaterThan(1e-12), node(normalize(raw)), vec3(0))).toVar()
  const normal = node(select(node(dot(unit, relativePos)).greaterThan(0), unit.negate(), unit)).toVar()
  const blockFace = step(0.99, max(abs(normal.x), max(abs(normal.y), abs(normal.z)))).toVar()
  const moved = node(coord)
    .add(node(u.shadowMatrix).mul(vec4(normal.mul(blockFace).mul(u.shadowNormalOffset), 0)).xyz)
    .toVar()
  return shadowedSkyLight(sky, moved, length(relativePos.xz), mix(float(1), facingSun(normal, u), blockFace), fx)
}
