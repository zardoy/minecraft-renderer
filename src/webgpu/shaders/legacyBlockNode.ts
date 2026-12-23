/**
 * TSL material for quad geometry: non-full blocks (stairs, slabs, fences, plants, models) and, in
 * its transparent variant, blended geometry (water, glass, ice).
 *
 * Pure vertex pulling: the geometry carries no attributes. The draw is the chunked indexed draw of
 * `cullCompute.ts`; each corner vertex finds its quad through the cull pass's visible list and its
 * corner through the quad's permutation (see `quadCornerPermutation`), then reads the packed
 * vertex streams of `GlobalLegacyBufferGPU`.
 *
 * Lighting mirrors the WebGL legacy shader: atlas x vertex colour x lightmap(max(block,
 * min(sky, skyLevel))), alpha-tested at 0.1 (or blended for the transparent variant).
 */

import * as THREE from 'three/webgpu'
import {
  Fn,
  If,
  vec2,
  vec3,
  vec4,
  int,
  uint,
  float,
  uniform,
  texture,
  instanceIndex,
  vertexIndex,
  cameraProjectionMatrix,
  modelViewMatrix,
  mix,
  max,
  min,
  clamp,
  pow,
  smoothstep,
  select,
  Discard
} from 'three/tsl'

import { storageTyped } from './tslCompat'
import { SECTION_INDEX_SHIFT, type GlobalLegacyBufferGPU } from '../globalLegacyBufferGPU'
import { SECTION_META_STRIDE } from '../globalBlockBufferGPU'
import { DRAW_CHUNK_QUADS, VISIBLE_SENTINEL } from '../cullCompute'
import { DEFAULT_LIGHTMAP_PARAMS } from '../../lib/blockEntityLighting'

export type LegacyBlockUniforms = ReturnType<typeof createLegacyBlockUniforms>

export function createLegacyBlockUniforms() {
  return {
    sectionOriginRel: uniform(new THREE.Vector3(0, 0, 0)),
    originDelta: uniform(new THREE.Vector3(0, 0, 0)),
    cameraOriginFrac: uniform(new THREE.Vector3(0, 0, 0)),
    skyLevel: uniform(1),
    lightCurve: uniform(DEFAULT_LIGHTMAP_PARAMS.curve),
    minBrightness: uniform(DEFAULT_LIGHTMAP_PARAMS.minBrightness),
    lightGamma: uniform(DEFAULT_LIGHTMAP_PARAMS.gamma),
    alphaTest: uniform(0.1),
    fogColor: uniform(new THREE.Color(0xff_ff_ff)),
    fogNear: uniform(1),
    fogFar: uniform(1000),
    fogEnabled: uniform(0)
  }
}

export type LegacyBlockMaterialOptions = {
  /** Blended (water, glass, ice): alpha blending, no depth writes, no cutout. */
  transparent?: boolean
}

export function createLegacyBlockNodeMaterial(
  stream: GlobalLegacyBufferGPU,
  visibleQuads: THREE.StorageBufferAttribute,
  atlas: THREE.Texture,
  u: LegacyBlockUniforms,
  opts: LegacyBlockMaterialOptions = {}
) {
  const material = new THREE.NodeMaterial()
  material.name = opts.transparent ? 'blendBlockNodeMaterial' : 'legacyBlockNodeMaterial'

  const posSkyBuf = storageTyped(stream.posSky, 'vec4', stream.posSky.count).toReadOnly()
  const colBlockBuf = storageTyped(stream.colBlock, 'vec4', stream.colBlock.count).toReadOnly()
  const uvsBuf = storageTyped(stream.uvs, 'vec2', stream.uvs.count).toReadOnly()
  const quadMetaBuf = storageTyped(stream.quadMeta, 'uint', stream.quadMeta.count * 2).toReadOnly()
  const sectionMetaBuf = storageTyped(stream.sectionMeta, 'int', stream.sectionMeta.count * SECTION_META_STRIDE).toReadOnly()
  const visibleBuf = storageTyped(visibleQuads, 'uint', visibleQuads.count).toReadOnly()

  const vUv = vec2(0).toVar('vUvQuad').toVarying()
  const vColor = vec3(1).toVar('vColorQuad').toVarying()
  const vSky = float(0).toVar('vSkyQuad').toVarying()
  const vBlock = float(0).toVar('vBlockQuad').toVarying()
  const vFogDepth = float(0).toVar('vFogDepthQuad').toVarying()

  material.vertexNode = Fn(() => {
    const listIndex = uint(instanceIndex)
      .mul(uint(DRAW_CHUNK_QUADS))
      .add(uint(vertexIndex).shiftRight(uint(2)))
      .toVar()
    const listed = visibleBuf.element(listIndex).toVar()
    const live = listed.notEqual(uint(VISIBLE_SENTINEL)).toVar()
    const quad = select(live, listed, uint(0)).toVar()

    const vertBase = quadMetaBuf.element(quad.mul(uint(2))).toVar()
    const packed = quadMetaBuf.element(quad.mul(uint(2)).add(uint(1))).toVar()
    const slot = uint(vertexIndex).bitAnd(uint(3))
    const corner = packed.shiftRight(slot.mul(uint(2))).bitAnd(uint(3))
    const vertexId = vertBase.add(corner).toVar()

    const sectionIndex = packed.shiftRight(uint(SECTION_INDEX_SHIFT)).bitAnd(uint(0xf_ff_ff))
    const s = int(sectionIndex).mul(int(SECTION_META_STRIDE)).toVar()

    const posSky = posSkyBuf.element(vertexId).toVar()
    const colBlock = colBlockBuf.element(vertexId).toVar()
    vUv.assign(uvsBuf.element(vertexId))
    vColor.assign(colBlock.xyz)
    vSky.assign(posSky.w)
    vBlock.assign(colBlock.w)

    // positions are relative to the section centre; the section record holds section indices
    const sectionBase = vec3(
      float(sectionMetaBuf.element(s).sub(int(u.sectionOriginRel.x)).mul(int(16))),
      float(
        sectionMetaBuf
          .element(s.add(int(1)))
          .sub(int(u.sectionOriginRel.y))
          .mul(int(16))
      ),
      float(
        sectionMetaBuf
          .element(s.add(int(2)))
          .sub(int(u.sectionOriginRel.z))
          .mul(int(16))
      )
    )
    const relativePos = sectionBase.add(u.originDelta).add(posSky.xyz).add(vec3(8)).sub(u.cameraOriginFrac)

    const mvPosition = modelViewMatrix.mul(vec4(relativePos, 1))
    vFogDepth.assign(mvPosition.z.negate())
    const clip = cameraProjectionMatrix.mul(mvPosition).toVar()
    If(live.not(), () => {
      clip.assign(vec4(2, 2, 2, 1))
    })
    return clip
  })()

  material.fragmentNode = Fn(() => {
    const baseColor = texture(atlas, vUv).toVar()

    If(baseColor.a.lessThan(opts.transparent ? float(0.01) : u.alphaTest), () => {
      Discard()
    })

    const L = max(vBlock, min(vSky, u.skyLevel))
    const curved = L.div(float(4).sub(L.mul(3)))
    const shaped = mix(L, curved, u.lightCurve)
    const lifted = mix(u.minBrightness, float(1), shaped)
    const brightness = clamp(pow(lifted, u.lightGamma), 0, 1)

    const out = vec4(baseColor.rgb.mul(vColor).mul(brightness), baseColor.a).toVar()

    If(u.fogEnabled.greaterThan(0.5), () => {
      out.rgb.assign(mix(out.rgb, u.fogColor, smoothstep(u.fogNear, u.fogFar, vFogDepth)))
    })

    return out
  })()

  // models have faces seen from both sides (plants, panes)
  material.side = THREE.DoubleSide
  // three draws transparent double-sided meshes twice (back faces, then front) unless told not to; ShaderMaterial (WebGL) defaults to once
  material.forceSinglePass = true
  material.depthTest = true
  if (opts.transparent) {
    material.transparent = true
    material.blending = THREE.NormalBlending
    material.depthWrite = false
  } else {
    material.transparent = false
    material.depthWrite = true
  }

  return material
}
