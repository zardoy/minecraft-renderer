/**
 * TSL port of `three/shaders/cubeBlockShader.ts` (GLSL3) for the WebGPU backend.
 *
 * Differences from the WebGL path, all deliberate:
 *
 *  - Face words are read from a **storage buffer** as `uvec4` (interleaved, exactly the
 *    layout the mesher already emits) instead of 4 planar instanced attributes. The
 *    WebGL path de-interleaves on the CPU; here we upload the mesher output as-is.
 *  - Faces come through `visibleFaces`, the list the cull compute pass writes, and are drawn
 *    with one indexed indirect draw in chunks (see `cullCompute.ts`).
 *  - Geometry/UV tables are imported from `faceTables.ts` rather than duplicated as
 *    GLSL literals.
 *
 * Bit layout is shared with the WebGL path via WORD0..WORD3 from shaderCubeFormat.ts —
 * the one thing that must never diverge.
 */

import * as THREE from 'three/webgpu'
import {
  Fn,
  If,
  Discard,
  vec2,
  vec3,
  vec4,
  ivec2,
  int,
  uint,
  float,
  uniform,
  texture,
  instanceIndex,
  vertexIndex,
  cameraProjectionMatrix,
  modelViewMatrix,
  select,
  mix,
  max,
  min,
  abs,
  clamp,
  length,
  pow,
  smoothstep,
  step
} from 'three/tsl'

import { WORD0, WORD1, WORD2, WORD3 } from '../../mesher-shared/shaderCubeFormat'
import { FACE_BASE, FACE_DU, FACE_DV, FACE_NORMAL } from './faceTables'
import { faceUvTsl } from './faceUvTsl'
import { storageTyped, ivec2n, node } from './tslCompat'
import { createFogDirections, fogDistanceTsl } from './fogNode'
import { colorGrade, cubeSkyLight, emissionAlpha, facingSun, leafSway, shadowCoord, withHeldLight } from './blockEffectsNode'
import type { BlockEffectsGPU } from '../blockEffectsGPU'
import { DRAW_CHUNK_QUADS, VISIBLE_SENTINEL, listPlace } from '../cullCompute'
import type { SectionFadeGPU } from '../sectionFadeGPU'
import { blendFading, fadeIn } from './sectionFadeNode'
import { loadMipmap, mipmapLevel } from './mipmapNode'
import { DEFAULT_LIGHTMAP_PARAMS, type BlockLightmapParams } from '../../lib/blockEntityLighting'

/** Uniforms mirrored from the GLSL material, exposed for the renderer to drive. */
export type CubeBlockUniforms = ReturnType<typeof createCubeBlockUniforms>

export function createCubeBlockUniforms(fogDirections = createFogDirections()) {
  return {
    // Held as vec3 and converted with int() at use sites: TSL's typed-uniform overloads
    // don't cover ivec3, and section indices are exact in float32 at any renderable range.
    sectionOriginRel: uniform(new THREE.Vector3(0, 0, 0)),
    originDelta: uniform(new THREE.Vector3(0, 0, 0)),
    cameraOriginFrac: uniform(new THREE.Vector3(0, 0, 0)),
    skyLevel: uniform(1),
    lightCurve: uniform(DEFAULT_LIGHTMAP_PARAMS.curve),
    minBrightness: uniform(DEFAULT_LIGHTMAP_PARAMS.minBrightness),
    lightGamma: uniform(DEFAULT_LIGHTMAP_PARAMS.gamma),
    shadingTheme: uniform(0),
    cardinalLight: uniform(0),
    fogColor: uniform(new THREE.Color(0xff_ff_ff)),
    fogNear: uniform(1),
    fogFar: uniform(1000),
    fogEnabled: uniform(0),
    fogDirections
  }
}

/** Indexes a constant table by a dynamic node value without a loop (6 entries). */
function selectVec3(table: readonly (readonly [number, number, number])[], idx: any) {
  let result: any = vec3(...table[table.length - 1])
  for (let i = table.length - 2; i >= 0; i--) {
    result = select(idx.equal(int(i)), vec3(...table[i]), result)
  }
  return result
}

/** Mirrors `applyLightmap` in blockEntityLighting.ts / APPLY_LIGHTMAP_GLSL. */
export const applyLightmapTsl = (L: any, u: Pick<CubeBlockUniforms, 'lightCurve' | 'minBrightness' | 'lightGamma'>) => {
  const curved = L.div(float(4).sub(L.mul(3)))
  const shaped = mix(L, curved, u.lightCurve)
  const lifted = node(mix(u.minBrightness, float(1), shaped)).toVar()
  // 1 is the default, and a power for every pixel takes a weak phone 2 ms per frame
  return clamp(select(u.lightGamma.equal(1), lifted, pow(lifted, u.lightGamma)), 0, 1)
}

/** Mirrors `sideShadingFromFaceId`. */
export const sideShadingTsl = (faceId: any, theme: any, cardinal: any) => {
  const n = selectVec3(FACE_NORMAL, faceId)
  const hc = float(0.8).add(max(float(0), n.x.mul(0.66).add(n.y.mul(0.66)).add(n.z.mul(0.33))).mul(0.5))
  const nether = float(0.5).add(abs(n.x.mul(0.1).add(n.y.mul(0.4)).add(n.z.mul(0.3))))
  const vanilla = float(0.75)
    .add(n.y.mul(0.25))
    .add(abs(n.z).sub(abs(n.x).mul(3)).mul(0.05))
  return mix(mix(vanilla, nether, cardinal), hc, theme)
}

export type CubeBlockNodeResources = {
  /** Interleaved uvec4 face words, one per face slot. */
  faceWords: THREE.StorageBufferAttribute
  /** Visible face slots written by the cull pass, sentinel-padded to whole draw chunks. */
  visibleFaces: THREE.StorageBufferAttribute
  atlas: THREE.Texture
  tintPalette: THREE.Texture
}

/**
 * Corner (vi, 0..3) for each slot of the shared [0,1,2, 2,1,3] quad pattern, per face mode:
 *   0 normal, 1 reversed winding (SOUTH/NORTH), 2 flipped diagonal (AO), 3 flipped + reversed.
 * Gives the same triangles as VI_NORMAL / VI_FLIPPED and the corner 1<->2 swap of the GLSL
 * shader. Packed 2 bits per entry into one constant.
 */
const CORNER_PERMUTATIONS = [
  [0, 1, 2, 3],
  [0, 2, 1, 3],
  [1, 3, 0, 2],
  [2, 3, 0, 1]
] as const
const CORNER_PERMUTATION_BITS = CORNER_PERMUTATIONS.flat().reduce<number>((bits, corner, i) => (bits | (corner << (i * 2))) >>> 0, 0)

export type CubeBlockMaterialOptions = {
  /**
   * Drop transparent texels (leaves, the grass block's side overlay). Only for faces that have some: a shader that can
   * discard switches off hidden surface removal on tile-based GPUs (Apple, Mali, Adreno). Faces without holes in a pass
   * of their own: 7-20% less GPU time per frame on an M-series Mac at render distance 16.
   */
  cutout?: boolean
  effects?: BlockEffectsGPU
  /** Depth only, seen from the sun: positions relative to the camera's section go through this matrix. */
  casterMatrix?: THREE.Matrix4
  /** Blends in the sections that are still fading (`FadeCull`). */
  fade?: SectionFadeGPU
}

export function createCubeBlockNodeMaterial(
  res: CubeBlockNodeResources,
  u: CubeBlockUniforms = createCubeBlockUniforms(),
  opts: CubeBlockMaterialOptions = {}
) {
  const material = new THREE.NodeMaterial()
  // the shader below does it; three would add the scene's fog a second time
  material.fog = false
  material.name = opts.cutout ? 'cutoutCubeBlockNodeMaterial' : 'cubeBlockNodeMaterial'
  const tilesPerRow = Math.max(1, Math.round((res.atlas.image as { width: number }).width / 16))
  const fx = opts.casterMatrix ? undefined : opts.effects
  const casterMatrix = opts.casterMatrix && node(uniform(opts.casterMatrix))
  const mipmaps = fx?.switches.mipmaps ? fx.mipmaps : undefined
  const shadows = !!fx && fx.switches.sunShadows !== 'off' && !!fx.shadowMap

  const faceWordsBuf = storageTyped(res.faceWords, 'uvec4', res.faceWords.count).toReadOnly()
  const visibleBuf = storageTyped(res.visibleFaces, 'uint', res.visibleFaces.count).toReadOnly()

  // Varyings shared between vertex and fragment stages.
  const vBlockLight = float(0).toVar('vBlockLight').toVarying()
  const vSkyLight = float(0).toVar('vSkyLight').toVarying()
  const vAo = float(0).toVar('vAo').toVarying()
  const vUv = vec2(0).toVar('vUv').toVarying()
  const vFogDepth = float(0).toVar('vFogDepth').toVarying()
  // the same at all 4 corners: worked out here once per vertex instead of per pixel
  const vTileOrigin = ivec2n(0, 0).toVar('vTileOrigin').toVarying()
  const vTintShade = vec3(1).toVar('vTintShade').toVarying()
  const vShadowCoord = shadows ? vec3(0).toVar('vShadowCoord').toVarying() : undefined
  /** x: facing the sun, y: sideways distance from the camera. */
  const vShadowFacing = shadows ? vec2(0).toVar('vShadowFacing').toVarying() : undefined

  const vFade = opts.fade && vec4(0).toVar('vFade').toVarying()

  material.vertexNode = Fn(() => {
    // one instance = one chunk of the visible list, 4 indexed corners per face
    const listIndex = uint(instanceIndex)
      .mul(uint(DRAW_CHUNK_QUADS))
      .add(uint(vertexIndex).shiftRight(uint(2)))
      .toVar()
    const listed = visibleBuf.element(listPlace(res.visibleFaces, listIndex, !!opts.fade)).toVar()
    const live = listed.notEqual(uint(VISIBLE_SENTINEL)).toVar()
    const w = faceWordsBuf.element(select(live, listed, uint(0))).toVar()
    const w0 = w.x.toVar()
    const w1 = w.y.toVar()
    const w2 = w.z.toVar()
    const w3 = w.w.toVar()

    const faceId = w0.shiftRight(uint(WORD0.FACE_SHIFT)).bitAnd(uint(0x7)).toVar()
    const faceIdI = int(faceId).toVar()
    const diagonalFlag = w2.shiftRight(uint(WORD2.DIAGONAL_FLAG_SHIFT)).bitAnd(uint(0x1)).toVar()
    const reversed = select(faceIdI.equal(int(4)).or(faceIdI.equal(int(5))), uint(1), uint(0))
    const permutation = diagonalFlag.mul(uint(2)).add(reversed)
    const slot = uint(vertexIndex).bitAnd(uint(3))
    const viU = uint(CORNER_PERMUTATION_BITS)
      .shiftRight(permutation.mul(uint(4)).add(slot).mul(uint(2)))
      .bitAnd(uint(3))
      .toVar()
    const vi: any = int(viU).toVar()

    const u01 = float(vi.bitAnd(int(1))).toVar()
    const v01 = float(vi.shiftRight(int(1)).bitAnd(int(1))).toVar()

    // --- word0: block-local position, tint, AO ---
    const lx = w0.bitAnd(uint(0xf))
    const ly = w0.shiftRight(uint(WORD0.LY_SHIFT)).bitAnd(uint(0xf))
    const lz = w0.shiftRight(uint(WORD0.LZ_SHIFT)).bitAnd(uint(0xf))
    const tint = w0.shiftRight(uint(WORD0.TINT_SHIFT)).bitAnd(uint(0xff))

    const aoShift = uint(WORD0.AO_SHIFT).add(viU.mul(uint(WORD0.AO_BITS_PER_CORNER)))
    const aoLevel = w0.shiftRight(aoShift).bitAnd(uint(0x3))
    vAo.assign(float(aoLevel).add(1).div(4))

    // --- word1: per-corner sky (high nibble) + block (low nibble) light ---
    const lightRaw = w1.shiftRight(viU.mul(uint(WORD1.LIGHT_BITS_PER_CORNER))).bitAnd(uint(0xff))
    vSkyLight.assign(float(lightRaw.shiftRight(uint(4)).bitAnd(uint(0xf))).div(15))
    const blockLight = float(lightRaw.bitAnd(uint(0xf))).div(15)

    // --- word2: texture index ---
    const texIndex = int(w2.bitAnd(uint((1 << WORD2.TEX_INDEX_BITS) - 1))).toVar()
    vTileOrigin.assign(ivec2n(texIndex.mod(int(tilesPerRow)), texIndex.div(int(tilesPerRow))).mul(int(16)))
    vTintShade.assign(
      texture(res.tintPalette)
        .load(ivec2(int(tint), int(0)))
        .rgb.mul(sideShadingTsl(faceIdI, u.shadingTheme, u.cardinalLight))
    )

    // --- Per-face UV, generated from the same FACE_UV_TERMS as the GLSL path ---
    const uv = faceUvTsl(faceIdI, u01, v01).toVar()
    If(w2.shiftRight(uint(WORD2.FLIP_U_SHIFT)).bitAnd(uint(0x1)).notEqual(uint(0)), () => {
      uv.x.assign(float(1).sub(uv.x))
    })
    If(w0.shiftRight(uint(WORD0.FLIP_V_SHIFT)).bitAnd(uint(0x1)).notEqual(uint(0)), () => {
      uv.y.assign(float(1).sub(uv.y))
    })
    vUv.assign(uv)

    // --- Position: section base (x16) + face quad + block-local, all camera-relative ---
    const sX = int(w3.bitAnd(uint(0xffff)).bitOr(w2.shiftRight(uint(WORD2.SECTION_X_HI_SHIFT)).bitAnd(uint(0x3f)).shiftLeft(uint(16)))).sub(
      int(WORD3.SECTION_BIAS)
    )
    const sZ = int(
      w3
        .shiftRight(uint(16))
        .bitAnd(uint(0xffff))
        .bitOr(w2.shiftRight(uint(WORD2.SECTION_Z_HI_SHIFT)).bitAnd(uint(0x3f)).shiftLeft(uint(16)))
    ).sub(int(WORD3.SECTION_BIAS))
    const sY = int(w2.shiftRight(uint(WORD2.SECTION_Y_SHIFT)).bitAnd(uint((1 << WORD2.SECTION_Y_BITS) - 1))).sub(int(4))

    const sectionBase = vec3(
      float(sX.sub(int(u.sectionOriginRel.x)).mul(int(16))),
      float(sY.sub(int(u.sectionOriginRel.y)).mul(int(16))),
      float(sZ.sub(int(u.sectionOriginRel.z)).mul(int(16)))
    )

    const facePos = selectVec3(FACE_BASE, faceIdI).add(selectVec3(FACE_DU, faceIdI).mul(u01)).add(selectVec3(FACE_DV, faceIdI).mul(v01))
    const blockLocal = vec3(float(lx), float(ly), float(lz))
    const sectionPos = sectionBase.add(facePos).add(blockLocal).toVar()
    // leaves have holes in their texture, so they are all in this pass
    if (opts.cutout && fx?.switches.wavingFoliage) sectionPos.addAssign(leafSway(texIndex, sectionPos, fx))
    const relativePos = sectionPos.add(u.originDelta).sub(u.cameraOriginFrac).toVar()
    vBlockLight.assign(withHeldLight(blockLight, relativePos, fx))
    if (fx && vShadowCoord && vShadowFacing) {
      const normal = selectVec3(FACE_NORMAL, faceIdI).toVar()
      vShadowCoord.assign(shadowCoord(sectionPos, normal, fx.uniforms))
      vShadowFacing.assign(vec2(facingSun(normal, fx.uniforms), length(relativePos.xz)))
    }

    vFogDepth.assign(fogDistanceTsl(relativePos, u.fogNear, u.fogDirections))
    if (opts.fade && vFade) {
      const columnCenter = sectionBase.add(u.originDelta).sub(u.cameraOriginFrac).xz.add(8)
      vFade.assign(vec4(facePos.add(blockLocal), opts.fade.visibility({ x: sX, y: sY, z: sZ }, columnCenter)))
    }

    // sentinel (past this frame's visible count): all corners on one point outside the clip volume
    const clip = (casterMatrix ? casterMatrix.mul(vec4(sectionPos, 1)) : cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(relativePos, 1)))).toVar()
    If(live.not(), () => {
      clip.assign(vec4(2, 2, 2, 1))
    })
    return clip
  })()

  material.fragmentNode = Fn(() => {
    // Pixelated atlas sample (texelFetch equivalent, no filtering).
    if (casterMatrix && !opts.cutout) return vec4(1)
    const texel = vTileOrigin.add(clamp(ivec2n(vUv.mul(16)), ivec2n(0), ivec2n(15)))
    const baseColor = (mipmaps ? vec4(1) : node(texture(res.atlas).load(texel))).toVar()
    /** At full size whatever the distance: decides what glows. */
    let sharpColor: any = baseColor
    if (fx && mipmaps) {
      const level = mipmapLevel(vUv.mul(16), fx.uniforms.mipmapLevels)
      const needsSharp = fx.switches.blockEmission || opts.cutout
      if (needsSharp) sharpColor = texture(res.atlas).load(texel).toVar()
      If(level.greaterThan(int(0)), () => {
        const small = loadMipmap(mipmaps, texel, level).toVar()
        if (opts.cutout) {
          // the side overlay of grass blocks has no smaller versions
          small.assign(select(small.a.equal(0), sharpColor, vec4(small.rgb, step(1.5 / 255, small.a))))
        }
        baseColor.assign(small)
      }).Else(() => {
        baseColor.assign(needsSharp ? sharpColor : texture(res.atlas).load(texel))
      })
    }

    if (opts.cutout) {
      If(baseColor.a.lessThan(0.01), () => {
        Discard()
      })
    }

    if (casterMatrix) return vec4(1)

    let sky: any = min(vSkyLight, u.skyLevel)
    if (fx && vShadowCoord && vShadowFacing) sky = cubeSkyLight(sky, vShadowCoord, vShadowFacing.y, vShadowFacing.x, fx)
    const L = max(vBlockLight, sky)
    const Lm = applyLightmapTsl(L, u)
    const aoFactor = mix(vAo.mul(0.8).add(0.2), vAo, u.shadingTheme)

    // full cubes are opaque; with bloom on, alpha carries how much they glow
    const alpha = fx?.switches.blockEmission ? emissionAlpha(vTileOrigin.div(int(16)), sharpColor.rgb.mul(vTintShade), fx) : float(1)
    const lit = baseColor.rgb.mul(vTintShade).mul(Lm.mul(aoFactor))
    const out = vec4(fx?.switches.colorGrading ? colorGrade(lit, fx.uniforms) : lit, alpha).toVar()

    If(u.fogEnabled.greaterThan(0.5), () => {
      const fogFactor = smoothstep(u.fogNear, u.fogFar, vFogDepth)
      out.rgb.assign(mix(out.rgb, u.fogColor, fogFactor))
    })

    return vFade ? fadeIn(out, vFade, !!fx?.switches.futuristicReveal) : out
  })()

  material.transparent = false
  material.side = casterMatrix ? THREE.DoubleSide : THREE.FrontSide
  material.depthWrite = true
  material.depthTest = true
  if (opts.fade) blendFading(material)

  return { material, uniforms: u }
}
