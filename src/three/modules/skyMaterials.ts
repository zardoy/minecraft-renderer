import * as THREE from 'three'

export type StarAttributes = { positions: Float32Array; colors: Float32Array; sizes: Float32Array }

export type Stars = {
  object: THREE.Object3D
  /** Seconds, drives the twinkling. */
  setTime(time: number): void
  dispose(): void
}

export type CloudMaterials = {
  uniforms: {
    color: { value: THREE.Color }
    opacity: { value: number }
    /** Clouds fade out between these distances from the camera, in blocks. */
    fadeStart: { value: number }
    fadeEnd: { value: number }
  }
  /** Same vertices as `main`, writes only depth: keeps overlapping cloud faces from blending twice. */
  depthOnly: THREE.Material
  main: THREE.Material
}

/** The sky shaders that three.js cannot translate between WebGL (GLSL) and WebGPU (TSL): each renderer brings its own. */
export type SkyMaterials = {
  createStars(stars: StarAttributes): Stars
  createClouds(): CloudMaterials
}

// Get Three.js revision as integer
const threeVersion = parseInt(THREE.REVISION.replaceAll(/\D+/g, ''), 10)
const COLORSPACE_FRAGMENT = threeVersion >= 154 ? 'colorspace_fragment' : 'encodings_fragment'

const starVertexShader = /* glsl */ `
  uniform float time;
  attribute float size;
  varying vec3 vColor;
  attribute vec3 color;
  void main() {
    vColor = color;
    vec4 mvPosition = modelViewMatrix * vec4(position, 0.5);
    gl_PointSize = 0.7 * size * (30.0 / -mvPosition.z) * (3.0 + sin(time + 100.0));
    gl_Position = projectionMatrix * mvPosition;
  }`

const starFragmentShader = /* glsl */ `
  uniform sampler2D pointTexture;
  varying vec3 vColor;
  void main() {
    gl_FragColor = vec4(vColor, 1.0);

    #include <tonemapping_fragment>
    #include <${COLORSPACE_FRAGMENT}>
  }`

const cloudVertexShader = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_vertex>
  attribute float shade;
  varying vec2 vLocal;
  varying float vShade;
  void main() {
    vLocal = (modelMatrix * vec4(position, 1.0)).xz;
    vShade = shade;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    #include <logdepthbuf_vertex>
  }
`

const cloudFragmentShader = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_fragment>
  uniform vec3 color;
  uniform float opacity;
  uniform float fadeStart;
  uniform float fadeEnd;
  varying vec2 vLocal;
  varying float vShade;
  void main() {
    #include <logdepthbuf_fragment>
    float alpha = opacity * (1.0 - smoothstep(fadeStart, fadeEnd, length(vLocal)));
    if (alpha <= 0.0) discard;
    gl_FragColor = vec4(color * vShade, alpha);
    #include <tonemapping_fragment>
    #include <${COLORSPACE_FRAGMENT}>
  }
`

export const skyMaterialsWebGL: SkyMaterials = {
  createStars({ positions, colors, sizes }) {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1))
    const material = new THREE.ShaderMaterial({
      uniforms: { time: { value: 0 } },
      vertexShader: starVertexShader,
      fragmentShader: starFragmentShader,
      blending: THREE.AdditiveBlending,
      depthTest: true,
      depthWrite: false,
      transparent: true
    })
    return {
      object: new THREE.Points(geometry, material),
      setTime(time) {
        material.uniforms.time.value = time
      },
      dispose() {
        geometry.dispose()
        material.dispose()
      }
    }
  },

  createClouds() {
    const uniforms = {
      color: { value: new THREE.Color(1, 1, 1) },
      opacity: { value: 1 },
      fadeStart: { value: 0 },
      fadeEnd: { value: 1 }
    }
    const shared = {
      uniforms,
      vertexShader: cloudVertexShader,
      fragmentShader: cloudFragmentShader,
      side: THREE.DoubleSide,
      transparent: true,
      forceSinglePass: true
    }
    return {
      uniforms,
      depthOnly: new THREE.ShaderMaterial({ ...shared, depthWrite: true, colorWrite: false }),
      main: new THREE.ShaderMaterial({ ...shared, depthWrite: false })
    }
  }
}
