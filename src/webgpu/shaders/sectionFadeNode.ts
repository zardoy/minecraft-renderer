/**
 * The looks of chunks that are appearing, see `sectionFadeGPU.ts` for when. Only the draws of sections that are still appearing have
 * this in their shader, and only the chosen look.
 */

import * as THREE from 'three/webgpu'
import {
  Discard,
  If,
  abs,
  clamp,
  cross,
  dot,
  exp,
  float,
  floor,
  fract,
  fwidth,
  max,
  min,
  mix,
  normalize,
  pow,
  sin,
  smoothstep,
  step,
  vec2,
  vec3,
  vec4
} from 'three/tsl'

import type { ChunkReveal } from '../../three/chunkReveal'
import { node } from './tslCompat'

const CYAN = [0.05, 0.92, 0.93] as const

/** `lines`: only what glows, a draw of its own that hides nothing; `blocks`: only the blocks; `all`: both in one draw (water, glass). */
export type RevealPart = 'all' | 'blocks' | 'lines'

/** Looks whose glow is drawn on its own, over the blocks and from both sides. */
export const revealHasLines = (reveal: ChunkReveal): boolean => reveal === 'matrix'

export type RevealCorner = {
  /** Place in the section, 0..16 blocks. */
  place: any
  /** Lowest corner of the block in the section. */
  block: any
  /** Section indices (int nodes). */
  section: { x: any; y: any; z: any }
  /** Middle of the column relative to the camera, x and z. */
  columnCenter: any
  /** 0..1 along both sides of the quad; its two triangles meet where they add up to 1. */
  side: any
  /** How much of the section is there, 0..1. */
  there: any
}

const random = (p: any): any => fract(node(sin(dot(p, vec3(12.9898, 78.233, 37.719)))).mul(43758.5453))

const easeOut = (t: any): any => float(1).sub(pow(float(1).sub(t), 3))
/** Goes a little too far and comes back. */
const easeOutBack = (t: any): any => {
  const u = node(t).sub(1)
  return u.mul(u).mul(u.mul(2.4).add(1.4)).add(1)
}

/** Blocks from corner to corner of a column. */
const COLUMN_DIAGONAL = 22.7

/** Share of the time by which the far side of a column is later than the near one: the look runs away from the camera. */
const WAVE = 0.3

/** The block a quad belongs to, from its corners in the section. */
export function blockOfQuad(corners: any[]): any {
  const [a, b, c, d] = corners.map(node)
  const normal = node(normalize(cross(b.sub(a), c.sub(a))))
  return floor(a.add(b).add(c).add(d).mul(0.25).sub(normal.mul(0.05)))
}

export class RevealLook {
  /** xyz: place in the section, w: how much is there, already with the wave in it. */
  private readonly place = vec4(0, 0, 0, 1).toVar('vReveal').toVarying()
  /** xy: sides of the quad, z: random per block, w: random per section (`scan`: how far through the column). */
  private readonly quad = vec4(0).toVar('vRevealQuad').toVarying()

  constructor(
    private readonly reveal: ChunkReveal,
    /** Seconds, a float node. */
    private readonly now: any,
    private readonly part: RevealPart = 'all'
  ) {}

  /** In the vertex shader. Returns by how much to move the corner. */
  corner({ place, block, section, columnCenter, side, there }: RevealCorner): any {
    const sectionPart = vec3(float(node(section.x).bitAnd(63)), float(node(section.y).bitAnd(63)), float(node(section.z).bitAnd(63))).toVar()
    const perBlock = node(random(node(block).add(sectionPart.mul(16)))).toVar()
    /** 0..1 through the column, away from the camera. */
    const alongView = node(dot(node(place).xz.sub(8), normalize(node(columnCenter).add(0.001))))
      .div(COLUMN_DIAGONAL)
      .add(0.5)
      .toVar()
    const t = node(
      clamp(
        node(there)
          .mul(1 + WAVE)
          .sub(alongView.mul(WAVE)),
        0,
        1
      )
    ).toVar()
    // these two run through the column on their own
    const onItsOwn = this.reveal === 'fade' || this.reveal === 'scan'
    this.place.assign(vec4(place, onItsOwn ? there : t))
    this.quad.assign(vec4(side, perBlock, this.reveal === 'scan' ? alongView : random(sectionPart)))

    if (this.reveal === 'rise') {
      return vec3(0, node(easeOutBack(t)).sub(1).mul(22), 0)
    }
    if (this.reveal === 'build') {
      const own = node(clamp(t.mul(1.6).sub(perBlock.mul(0.6)), 0, 1)).toVar()
      const middle = node(block).add(0.5)
      return node(middle.sub(place))
        .mul(float(1).sub(easeOutBack(own)))
        .add(vec3(0, node(float(1).sub(easeOut(own))).mul(7), 0))
    }
    return vec3(0)
  }

  /**
   * In the fragment shader: the lit colour of a pixel -> colour already multiplied by its alpha, and the alpha.
   * `opacity`: of the finished pixel, for water and glass.
   */
  pixel(color: any, fog: any, opacity: any = float(1)): any {
    const t = this.place.w
    switch (this.reveal) {
      case 'matrix':
        return this.matrix(color, fog, opacity)
      case 'scan':
        return this.scan(color, fog, opacity)
      case 'dissolve':
        return this.dissolve(color, opacity)
      case 'rise':
        return covered(color, node(smoothstep(0, 0.35, t)).mul(opacity))
      case 'build':
        return covered(color, node(smoothstep(0, 0.12, clamp(t.mul(1.6).sub(this.quad.z.mul(0.6)), 0, 1))).mul(opacity))
      default:
        return covered(color, t.mul(opacity))
    }
  }

  /** Triangle edges as thin glowing lines with light running along them, then block after block fills in. */
  private matrix(color: any, fog: any, opacity: any): any {
    const t = this.place.w
    const { now } = this
    const side = this.quad.xy
    const perBlock = this.quad.z
    // in pixels: the lines are as thin far away as close by
    const perPixel = node(max(fwidth(side), vec2(1e-5))).toVar()
    const edge = node(min(side, vec2(1).sub(side)))
      .div(perPixel)
      .toVar()
    const diagonal = node(abs(side.x.add(side.y).sub(1)))
      .div(node(max(fwidth(side.x.add(side.y)), 1e-5)))
      .toVar()

    // the lines grow from one end to the other
    const grown = node(smoothstep(0, 1, clamp(t.mul(4).sub(perBlock.mul(0.6)), 0, 1))).toVar()
    const drawnX = step(side.x, grown)
    const drawnY = step(side.y, grown)
    // every triangle side is the same hair thin line: outlines that are bolder than the diagonals would show blocks instead of a grid
    const line = (distance: any) => float(1).sub(smoothstep(0.2, 0.9, distance))
    const wire = node(max(max(line(edge.y).mul(drawnX), line(edge.x).mul(drawnY)), line(diagonal).mul(drawnX))).toVar()
    // quads of a few pixels are all line: as bright as thin lines would be on average
    wire.mulAssign(clamp(float(1.1).sub(node(max(perPixel.x, perPixel.y)).mul(2.6)), 0.12, 1))

    // light running through the grid (the period fits into a section, so it goes on in the next one)
    const run = fract(this.place.x.add(this.place.y.mul(2)).add(this.place.z).div(16).sub(now.mul(1.1)))
    const head = node(pow(run, 9)).toVar()
    const pulse = node(sin(now.mul(5).add(this.quad.w.mul(6.28))))
      .mul(0.12)
      .add(0.5)
    const linesLeft = float(1).sub(smoothstep(0.6, 1, t))
    const glow = wire
      .mul(pulse.add(head.mul(1.3)))
      .mul(linesLeft)
      // nothing before its time
      .mul(smoothstep(0, 0.02, t))
      .mul(float(1).sub(node(fog).mul(0.6)))
      .toVar()

    const lineColor = node(mix(vec3(...CYAN), vec3(0.75, 1, 1), clamp(head.mul(wire), 0, 1))).mul(glow)
    // covers a little of what is behind: many layers of lines stay a picture instead of adding up to plain cyan
    const lineAlpha = clamp(glow.mul(0.85), 0, 1)
    if (this.part === 'lines') {
      If(glow.lessThan(0.01), () => {
        Discard()
      })
      return vec4(lineColor, lineAlpha)
    }

    const start = perBlock.mul(0.3).add(0.4)
    const solid = node(smoothstep(start, start.add(0.2), t)).toVar()
    const flash = solid.mul(float(1).sub(solid)).mul(4)
    const blocks = node(covered(mix(node(color).rgb, vec3(...CYAN), flash.mul(0.55)), solid.mul(opacity)))
    if (this.part === 'blocks') {
      If(solid.lessThan(0.01), () => {
        Discard()
      })
      return blocks
    }
    return vec4(blocks.rgb.add(lineColor), max(blocks.a, lineAlpha))
  }

  /** A see-through hologram, then a curtain of light runs through it, away from the camera, and leaves the blocks behind. */
  private scan(color: any, fog: any, opacity: any): any {
    const t = this.place.w
    /** Blocks beyond the curtain. */
    const beyond = node(this.quad.w.mul(COLUMN_DIAGONAL).sub(t.mul(29).sub(5))).toVar()
    const luminance = node(dot(node(color).rgb, vec3(0.3, 0.59, 0.11)))
    const stripes = node(
      smoothstep(
        0.25,
        0.75,
        abs(
          fract(this.place.y.mul(3).sub(this.now.mul(2)))
            .sub(0.5)
            .mul(2)
        )
      )
    )
    const holo = node(vec3(...CYAN)).mul(luminance.mul(0.9).add(0.25))
    const holoAlpha = stripes
      .mul(0.35)
      .add(0.25)
      .mul(smoothstep(0, 0.12, t))
      .mul(float(1).sub(node(fog).mul(0.5)))
    const solid = float(1).sub(smoothstep(-0.05, 0.05, beyond))
    const curtain = node(exp(node(abs(beyond)).mul(-1.8)))
      .add(
        node(exp(node(min(beyond, 0)).mul(0.45)))
          .mul(0.4)
          .mul(solid)
      )
      .mul(float(1).sub(smoothstep(0.88, 1, t)))
      .mul(smoothstep(0, 0.12, t))
    const body = mix(vec4(holo.mul(holoAlpha), holoAlpha), covered(color, opacity), solid)
    return vec4(node(body).rgb.add(vec3(...CYAN).mul(curtain)), clamp(node(body).a.add(curtain.mul(0.5)), 0, 1))
  }

  /** Small squares burn in with an ember edge. */
  private dissolve(color: any, opacity: any): any {
    const t = this.place.w
    const at = node(floor(this.place.xyz.mul(4).add(0.03))).toVar()
    // patches of a few blocks, their period fits into a section
    const wave = (axis: 'x' | 'y' | 'z', turns: number, shift: number) =>
      sin(
        node(at[axis])
          .mul((turns * Math.PI) / 32)
          .add(shift)
      )
    const patch = node(wave('x', 2, 0))
      .mul(wave('z', 2, 1))
      .add(node(wave('x', 5, 2).mul(wave('z', 4, 0))).mul(0.6))
      .add(node(wave('y', 4, 0)).mul(0.4))
      .mul(0.25)
      .add(0.5)
    const order = node(mix(random(at), patch, 0.72)).toVar()
    const since = node(t.mul(1.25).sub(order)).toVar()
    If(since.lessThan(0), () => {
      Discard()
    })
    const hot = node(float(1).sub(smoothstep(0.02, 0.2, since))).toVar()
    const ember = mix(vec3(1, 0.32, 0.04), vec3(1, 0.85, 0.45), smoothstep(0.5, 1, hot))
    return covered(mix(node(color).rgb, ember, hot), max(opacity, hot))
  }
}

const covered = (color: any, alpha: any): any => vec4(node(color).rgb.mul(alpha), alpha)

/** `RevealLook.pixel` over what is behind, but with depth: an appearing section hides its own back parts. */
export function blendAppearing(material: THREE.NodeMaterial, reveal: ChunkReveal, part: RevealPart = 'all'): void {
  material.transparent = true
  material.depthWrite = part !== 'lines'
  if (part === 'lines') material.side = THREE.DoubleSide
  // the frame's alpha (how much the terrain behind glows, for bloom) stays
  material.blending = THREE.CustomBlending
  material.blendEquation = THREE.AddEquation
  material.blendSrc = THREE.OneFactor
  material.blendDst = THREE.OneMinusSrcAlphaFactor
  material.blendSrcAlpha = THREE.ZeroFactor
  material.blendDstAlpha = THREE.OneFactor
}
