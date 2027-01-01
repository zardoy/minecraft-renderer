import type { PlayerObject } from 'skinview3d'
import * as THREE from 'three'

const LOG_DEPTH_BIAS = -2e-4 // tune visually; negative ≈ polygonOffset “closer”

function patchLogDepthBiasShader(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.uniforms.uLogDepthBias = { value: LOG_DEPTH_BIAS }
  shader.fragmentShader = shader.fragmentShader.replace(
    '#include <logdepthbuf_pars_fragment>',
    `#include <logdepthbuf_pars_fragment>\nuniform float uLogDepthBias;`
  )
  shader.fragmentShader = shader.fragmentShader.replace(
    '#include <logdepthbuf_fragment>',
    `#if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
      gl_FragDepth = log2( vFragDepth ) * logDepthBufFC * 0.5 + uLogDepthBias;
    #endif`
  )
}

function applyLogDepthBias(material: THREE.Material): void {
  if (material.userData.logDepthBiasApplied) return
  material.userData.logDepthBiasApplied = true
  material.onBeforeCompile = patchLogDepthBiasShader
  material.needsUpdate = true
}

/**
 * skinview3d makes physically based materials. They look the same as these, skins have no shine, but cost several times as much per
 * pixel: one player close to the camera took 4 ms (WebGL) to 7 ms (WebGPU) of every frame on a Mali-G52.
 */
function useLambertMaterials(playerObject: PlayerObject): void {
  const replaced = new Map<THREE.Material, THREE.MeshLambertMaterial>()
  const replace = (material: THREE.Material): THREE.Material => {
    if (!(material instanceof THREE.MeshStandardMaterial)) return material
    let lambert = replaced.get(material)
    if (!lambert) {
      lambert = new THREE.MeshLambertMaterial()
      THREE.Material.prototype.copy.call(lambert, material)
      lambert.map = material.map
      replaced.set(material, lambert)
      material.dispose()
    }
    return lambert
  }
  playerObject.traverse(object => {
    // the parts keep their materials in fields too, to give them the texture
    const holder = object as any
    for (const key of ['layer1Material', 'layer1MaterialBiased', 'layer2Material', 'layer2MaterialBiased', 'material']) {
      if (holder[key] instanceof THREE.Material) holder[key] = replace(holder[key])
    }
  })
}

/** Log-depth world: opaque cutout mats (alphaTest + depthWrite, not transparent sort). */
export function configurePlayerSkinMaterials(playerObject: PlayerObject): void {
  useLambertMaterials(playerObject)
  const skin = playerObject.skin as any
  const materials = [skin.layer1Material, skin.layer1MaterialBiased, skin.layer2Material, skin.layer2MaterialBiased]
  for (const mat of materials) {
    mat.transparent = false
    mat.alphaTest = 0.1
    mat.depthWrite = true
  }
  applyLogDepthBias(skin.layer1MaterialBiased)
  applyLogDepthBias(skin.layer2MaterialBiased)
}
