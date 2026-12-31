/** Firework particles for WebGPU, which has no point size: one instanced quad per particle, sized like the WebGL points. */

import * as THREE from 'three/webgpu'
import { Fn, attribute, cameraProjectionMatrix, float, length, min, modelViewMatrix, screenSize, texture, uint, vec2, vec4, vertexIndex } from 'three/tsl'

import { FIREWORKS_CONFIG, PARTICLE_ITEM_SIZES, createFireworksTexture, type ParticleAttributes, type ParticleLook } from '../three/fireworks'
import { node } from './shaders/tslCompat'

/** Points on WebGL do not get larger than this either (Chrome on a Mac), a particle right at the camera would fill the screen. */
const MAX_PIXELS = 511

function createMaterial(map: THREE.Texture): THREE.NodeMaterial {
  const material = new THREE.NodeMaterial()
  material.name = 'fireworkParticles'
  material.fog = false
  material.transparent = true
  material.depthWrite = false
  material.blending = THREE.AdditiveBlending

  const vUv = vec2(0).toVar('vUvParticle').toVarying()
  material.vertexNode = Fn(() => {
    const corner = vec2(float(uint(vertexIndex).bitAnd(uint(1))), float(uint(vertexIndex).shiftRight(uint(1)))).toVar()
    vUv.assign(corner)
    const view = node(modelViewMatrix)
      .mul(vec4(node(attribute('position', 'vec3')), 1))
      .toVar()
    const pixels = node(min)(
      node(attribute('adjustSize', 'float'))
        .mul(FIREWORKS_CONFIG.textureSize * 300)
        .div(length(view.xyz)),
      MAX_PIXELS
    )
    const clip = node(cameraProjectionMatrix).mul(view).toVar()
    return vec4(clip.xy.add(corner.mul(2).sub(1).mul(pixels).div(screenSize).mul(clip.w)), clip.zw)
  })()
  material.fragmentNode = node(attribute('color', 'vec4')).mul(texture(map, vUv))
  return material
}

export function createFireworkLookGPU(): ParticleLook {
  const map = createFireworksTexture()
  // shared: a rich firework is up to 150 clouds
  const material = createMaterial(map as unknown as THREE.Texture)
  return {
    createMesh(attributes) {
      const geometry = new THREE.InstancedBufferGeometry()
      geometry.setIndex([0, 1, 2, 2, 1, 3])
      for (const [name, itemSize] of Object.entries(PARTICLE_ITEM_SIZES)) {
        geometry.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(attributes[name as keyof ParticleAttributes]), itemSize))
      }
      geometry.instanceCount = attributes.mass.length
      const mesh = new THREE.Mesh(geometry, material)
      mesh.frustumCulled = false
      return mesh
    },
    disposeMesh(mesh) {
      mesh.geometry.dispose()
    },
    dispose() {
      material.dispose()
      map.dispose()
    }
  }
}
