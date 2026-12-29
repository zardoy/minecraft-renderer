import * as THREE from 'three/webgpu'
import {
  attribute,
  cameraProjectionMatrix,
  Discard,
  Fn,
  float,
  If,
  length,
  modelViewMatrix,
  modelWorldMatrix,
  positionGeometry,
  positionLocal,
  screenSize,
  sin,
  smoothstep,
  uniform,
  varying,
  vec4
} from 'three/tsl'
import type { SkyMaterials } from '../../three/modules/skyMaterials'
import { node } from './tslCompat'

/** The WebGL shaders of `skyMaterials.ts` in TSL, same formulas. */
export const skyMaterialsWebGPU: SkyMaterials = {
  createStars({ positions, colors, sizes }) {
    // WebGPU points are always one pixel, so every star is an instanced quad of the size WebGL gives its point
    const quad = new THREE.PlaneGeometry(1, 1)
    const geometry = new THREE.InstancedBufferGeometry()
    geometry.index = quad.index
    geometry.setAttribute('position', quad.getAttribute('position'))
    geometry.setAttribute('starPosition', new THREE.InstancedBufferAttribute(positions, 3))
    geometry.setAttribute('starColor', new THREE.InstancedBufferAttribute(colors, 3))
    geometry.setAttribute('starSize', new THREE.InstancedBufferAttribute(sizes, 1))
    geometry.instanceCount = sizes.length

    const time = uniform(0)
    const material = new THREE.MeshBasicNodeMaterial({
      blending: THREE.AdditiveBlending,
      depthTest: true,
      depthWrite: false,
      transparent: true,
      fog: false
    })
    material.vertexNode = Fn(() => {
      const viewPosition = modelViewMatrix.mul(vec4(attribute('starPosition', 'vec3') as any, 0.5)).toVar()
      const pixels = node(attribute('starSize', 'float'))
        .mul(0.7)
        .mul(float(30).div(viewPosition.z.negate()))
        .mul(sin(time.add(100)).add(3))
      const clip = node(cameraProjectionMatrix.mul(viewPosition)).toVar()
      const offset = node(positionGeometry.xy).mul(pixels).mul(2).div(screenSize).mul(clip.w)
      // infinitely far away (depth is reversed): any terrain hides them
      return vec4(clip.xy.add(offset), 0, clip.w)
    })()
    material.colorNode = node(varying(attribute('starColor', 'vec3') as any))

    const object = new THREE.Mesh(geometry, material)
    object.frustumCulled = false
    return {
      object,
      setTime(value) {
        time.value = value
      },
      dispose() {
        geometry.dispose()
        material.dispose()
      }
    }
  },

  createClouds() {
    const uniforms = {
      color: uniform(new THREE.Color(1, 1, 1)),
      opacity: uniform(1),
      fadeStart: uniform(0),
      fadeEnd: uniform(1)
    }
    const colorNode = Fn(() => {
      const fromCamera = node(varying(node(modelWorldMatrix.mul(vec4(positionLocal, 1))).xz))
      const alpha = uniforms.opacity.mul(float(1).sub(smoothstep(uniforms.fadeStart, uniforms.fadeEnd, node(length(fromCamera))))).toVar()
      If(alpha.lessThanEqual(0), () => {
        Discard()
      })
      return vec4(node(uniforms.color).mul(node(varying(attribute('shade', 'float') as any))), alpha)
    })()
    const createMaterial = (depthOnly: boolean) => {
      const material = new THREE.MeshBasicNodeMaterial({
        side: THREE.DoubleSide,
        transparent: true,
        forceSinglePass: true,
        fog: false,
        depthWrite: depthOnly,
        colorWrite: !depthOnly
      })
      material.colorNode = colorNode
      return material
    }
    return { uniforms: uniforms as any, depthOnly: createMaterial(true), main: createMaterial(false) }
  }
}
