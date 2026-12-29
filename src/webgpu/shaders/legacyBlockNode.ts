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

import { ivec2n, node, storageTyped } from './tslCompat'
import { createFogDirections, fogDistanceTsl } from './fogNode'
import { colorGrade, emissionAlpha, plantSway, quadSkyLight, shadowCoord } from './blockEffectsNode'
import type { BlockEffectsGPU } from '../blockEffectsGPU'
import { SECTION_INDEX_MASK, SECTION_INDEX_SHIFT, SWAY_LEVEL_SHIFT, type GlobalLegacyBufferGPU } from '../globalLegacyBufferGPU'
import { unpackVertexTsl } from '../quadVertexFormat'
import { SECTION_META_STRIDE } from '../globalBlockBufferGPU'
import { DRAW_CHUNK_QUADS, VISIBLE_SENTINEL, listPlace } from '../cullCompute'
import type { SectionFadeGPU } from '../sectionFadeGPU'
import { RevealLook, blendAppearing, blockOfQuad, type RevealPart } from './sectionFadeNode'
import { loadMipmap, mipmapLevel } from './mipmapNode'
import { DEFAULT_LIGHTMAP_PARAMS } from '../../lib/blockEntityLighting'

export type LegacyBlockUniforms = ReturnType<typeof createLegacyBlockUniforms>

export function createLegacyBlockUniforms(fogDirections = createFogDirections()) {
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
    fogEnabled: uniform(0),
    fogDirections
  }
}

export type LegacyBlockMaterialOptions = {
  /** Blended (water, glass, ice): alpha blending, no depth writes, no cutout. */
  transparent?: boolean
  effects?: BlockEffectsGPU
  /** Depth only, seen from the sun: positions relative to the camera's section go through this matrix. */
  casterMatrix?: THREE.Matrix4
  /** Start times of the sections. Blended geometry always fades by its own alpha; else this is the draw of the fading ones (`FadeCull`). */
  fade?: SectionFadeGPU
  fadePart?: RevealPart
}

export function createLegacyBlockNodeMaterial(
  stream: GlobalLegacyBufferGPU,
  visibleQuads: THREE.StorageBufferAttribute,
  atlas: THREE.Texture,
  u: LegacyBlockUniforms,
  opts: LegacyBlockMaterialOptions = {}
) {
  const material = new THREE.NodeMaterial()
  // the shader below does it; three would add the scene's fog a second time
  material.fog = false
  material.name = opts.transparent ? 'blendBlockNodeMaterial' : 'legacyBlockNodeMaterial'

  const verticesBuf = storageTyped(stream.vertices, 'uvec4', stream.vertices.count).toReadOnly()
  const quadMetaBuf = storageTyped(stream.quadMeta, 'uint', stream.quadMeta.count).toReadOnly()
  const sectionMetaBuf = storageTyped(stream.sectionMeta, 'int', stream.sectionMeta.count * SECTION_META_STRIDE).toReadOnly()
  const visibleBuf = storageTyped(visibleQuads, 'uint', visibleQuads.count).toReadOnly()

  const vUv = vec2(0).toVar('vUvQuad').toVarying()
  const vColor = vec3(1).toVar('vColorQuad').toVarying()
  const vSky = float(0).toVar('vSkyQuad').toVarying()
  const vBlock = float(0).toVar('vBlockQuad').toVarying()
  const vFogDepth = float(0).toVar('vFogDepthQuad').toVarying()
  const fx = opts.casterMatrix ? undefined : opts.effects
  const casterMatrix = opts.casterMatrix && node(uniform(opts.casterMatrix))
  const shadows = !!fx && fx.switches.sunShadows !== 'off' && !!fx.shadowMap
  const vShadowCoord = shadows ? vec3(0).toVar('vShadowCoordQuad').toVarying() : undefined
  const vRelativePos = shadows ? vec3(0).toVar('vRelativePosQuad').toVarying() : undefined

  const reveal = fx?.switches.chunkReveal ?? 'fade'
  const look = opts.fade && new RevealLook(reveal, opts.fade.clock.x, opts.fadePart)

  material.vertexNode = Fn(() => {
    const listIndex = uint(instanceIndex)
      .mul(uint(DRAW_CHUNK_QUADS))
      .add(uint(vertexIndex).shiftRight(uint(2)))
      .toVar()
    const listed = visibleBuf.element(listPlace(visibleQuads, listIndex, !!opts.fade && !opts.transparent)).toVar()
    const live = listed.notEqual(uint(VISIBLE_SENTINEL)).toVar()
    const quad = select(live, listed, uint(0)).toVar()

    const packed = quadMetaBuf.element(quad).toVar()
    const slot = uint(vertexIndex).bitAnd(uint(3))
    const corner = packed.shiftRight(slot.mul(uint(2))).bitAnd(uint(3))
    const vertex = unpackVertexTsl(verticesBuf.element(quad.mul(uint(4)).add(corner)).toVar())

    const sectionIndex = packed.shiftRight(uint(SECTION_INDEX_SHIFT)).bitAnd(uint(SECTION_INDEX_MASK))
    const s = int(sectionIndex).mul(int(SECTION_META_STRIDE)).toVar()

    vUv.assign(vertex.uv)
    vColor.assign(vertex.color)
    vSky.assign(vertex.sky)
    vBlock.assign(vertex.block)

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
    const sectionPos = sectionBase.add(vertex.position).add(vec3(8)).toVar()
    if (!opts.transparent && fx?.switches.wavingFoliage) {
      const level = packed.shiftRight(uint(SWAY_LEVEL_SHIFT).add(corner.mul(uint(2)))).bitAnd(uint(3))
      sectionPos.addAssign(plantSway(level, sectionPos, fx.uniforms))
    }
    if (opts.fade && look) {
      const section = { x: sectionMetaBuf.element(s), y: sectionMetaBuf.element(s.add(int(1))), z: sectionMetaBuf.element(s.add(int(2))) }
      const columnCenter = node(sectionBase.add(u.originDelta).sub(u.cameraOriginFrac).xz.add(8)).toVar()
      const side = vec2(float(slot.bitAnd(uint(1))), float(slot.shiftRight(uint(1))))
      const there = node(opts.fade.visibility(section, columnCenter)).toVar()
      // water and glass are always drawn with this shader
      If(there.lessThan(1), () => {
        const corners = [0, 1, 2, 3].map(i => unpackVertexTsl(verticesBuf.element(quad.mul(uint(4)).add(uint(i))).toVar()).position)
        const block = reveal === 'build' ? node(blockOfQuad(corners)).add(8) : vec3(0)
        sectionPos.addAssign(look.corner({ place: vertex.position.add(8), block, section, columnCenter, side, there }))
      })
    }
    const relativePos = sectionPos.add(u.originDelta).sub(u.cameraOriginFrac).toVar()
    if (fx && vShadowCoord && vRelativePos) {
      vShadowCoord.assign(shadowCoord(sectionPos, vec3(0), fx.uniforms))
      vRelativePos.assign(relativePos)
    }

    vFogDepth.assign(fogDistanceTsl(relativePos, u.fogNear, u.fogDirections))
    const clip = (casterMatrix ? casterMatrix.mul(vec4(sectionPos, 1)) : cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(relativePos, 1)))).toVar()
    If(live.not(), () => {
      clip.assign(vec4(2, 2, 2, 1))
    })
    return clip
  })()

  material.fragmentNode = Fn(() => {
    const baseColor = texture(atlas, vUv).toVar()
    const { width, height } = atlas.image as { width: number; height: number }
    const mipmaps = fx?.switches.mipmaps ? fx.mipmaps : undefined
    const texels = vUv.mul(vec2(width, height))
    const level = fx && mipmaps && mipmapLevel(texels, fx.uniforms.mipmapLevels)

    If(baseColor.a.lessThan(opts.transparent ? float(0.01) : u.alphaTest), () => {
      Discard()
    })

    if (casterMatrix) return vec4(1)

    /** At full size whatever the distance: decides what glows. */
    const sharpColor = level ? baseColor.rgb.toVar() : baseColor.rgb
    if (mipmaps && level) {
      If(level.greaterThan(int(0)), () => {
        const small = loadMipmap(mipmaps, ivec2n(texels), level).toVar()
        If(small.a.greaterThan(0), () => {
          baseColor.assign(small)
        })
      })
    }

    let sky: any = min(vSky, u.skyLevel)
    if (fx && vShadowCoord && vRelativePos) sky = quadSkyLight(sky, vShadowCoord, vRelativePos, fx)
    const L = max(vBlock, sky)
    const curved = L.div(float(4).sub(L.mul(3)))
    const shaped = mix(L, curved, u.lightCurve)
    const lifted = mix(u.minBrightness, float(1), shaped)
    const brightness = clamp(pow(lifted, u.lightGamma), 0, 1)

    const lit = baseColor.rgb.mul(vColor).mul(brightness)
    // with bloom on, the alpha of opaque pixels carries how much they glow
    const glows = !opts.transparent && fx?.switches.blockEmission
    const alpha = glows ? emissionAlpha(ivec2n(vUv.mul(vec2(width / 16, height / 16))), sharpColor.mul(vColor), fx) : baseColor.a
    const out = vec4(fx?.switches.colorGrading ? colorGrade(lit, fx.uniforms) : lit, alpha).toVar()

    const fogFactor = look && float(0).toVar()
    If(u.fogEnabled.greaterThan(0.5), () => {
      const fogFactorHere = smoothstep(u.fogNear, u.fogFar, vFogDepth)
      fogFactor?.assign(fogFactorHere)
      out.rgb.assign(mix(out.rgb, u.fogColor, fogFactorHere))
    })

    if (!look) return out
    return look.pixel(out, fogFactor, opts.transparent ? out.a : undefined)
  })()

  // the mesher emits both sides of whatever is seen from both (water, plants, panes): two-sided would draw those twice,
  // which made water 91% opaque instead of 70%
  material.side = casterMatrix ? THREE.DoubleSide : THREE.FrontSide
  material.depthTest = true
  if (opts.transparent) {
    material.transparent = true
    material.blending = THREE.NormalBlending
    material.premultipliedAlpha = !!look
    material.depthWrite = false
  } else {
    material.transparent = false
    material.depthWrite = true
    if (opts.fade) blendAppearing(material, reveal, opts.fadePart)
  }

  return material
}
