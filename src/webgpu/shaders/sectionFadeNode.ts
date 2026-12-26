/** Fragment side of the chunk fade, see `sectionFadeGPU.ts`; the looks are those of `three/shaders/sectionFadeGlsl.ts`. */

import * as THREE from 'three/webgpu'
import { Discard, If, float, fract, max, min, mix, smoothstep, vec3, vec4 } from 'three/tsl'

import { node } from './tslCompat'

const CYAN = [0.05, 0.92, 0.93] as const

/** The lit colour of a fading section. `fade`: xyz = place in the section in blocks, w = how much of the section is there. */
export function fadeIn(color: any, fade: any, futuristic: boolean): any {
  const there = fade.w
  if (!futuristic) return vec4(color.rgb, there)

  // distance to the nearest block edge on this face: on a face one axis is ~0, the edge distance is the middle one
  const f = node(fract(fade.xyz.add(0.0001))).toVar()
  const d = node(min(f, float(1).sub(f))).toVar()
  const edge = d.x
    .add(d.y)
    .add(d.z)
    .sub(min(d.x, min(d.y, d.z)))
    .sub(max(d.x, max(d.y, d.z)))
  const line = node(float(1).sub(smoothstep(0.03, 0.07, edge))).toVar()
  // first only the glowing edges (the rest of the block is not drawn yet), then the blocks fill in
  If(there.lessThan(0.35).and(line.lessThan(0.5)), () => {
    Discard()
  })
  const solid = node(smoothstep(0.35, 1, there)).toVar()
  const glow = vec3(...CYAN).mul(line.mul(0.9).add(0.35))
  return vec4(
    mix(glow, color.rgb, solid).add(
      vec3(...CYAN)
        .mul(line)
        .mul(0.6)
        .mul(float(1).sub(solid))
    ),
    1
  )
}

/** Blended over what is behind, but with depth: a fading section hides its own back parts. */
export function blendFading(material: THREE.NodeMaterial): void {
  material.transparent = true
  material.depthWrite = true
  // colour blends by the fade; the frame's alpha (how much the terrain behind glows, for bloom) stays
  material.blending = THREE.CustomBlending
  material.blendEquation = THREE.AddEquation
  material.blendSrc = THREE.SrcAlphaFactor
  material.blendDst = THREE.OneMinusSrcAlphaFactor
  material.blendSrcAlpha = THREE.ZeroFactor
  material.blendDstAlpha = THREE.OneFactor
}
