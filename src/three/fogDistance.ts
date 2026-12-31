/**
 * How far away something counts for the fog. In the air only the sideways distance counts: chunks end sideways, so there is nothing to
 * hide below, and with a low render distance the ground was gone in the fog when flying above it. Under water every direction counts.
 *
 * The fog's `near` tells the two apart (0 under water): every material with fog already gets it, three's own ones too.
 */

import * as THREE from 'three'

export const AIR_FOG_NEAR = 0.0025
export const WATER_FOG_NEAR = 0

/** `offset` is the point relative to the camera, along the world's axes. */
export const FOG_DISTANCE_GLSL = /* glsl */ `
float fogDistance(vec3 offset, float near) {
    return near > 0.0 ? length(offset.xz) : length(offset);
}
`

/** Vertex shader of our block materials. A corner per block is dense enough to work it out per vertex. */
export const BLOCK_FOG_PARS_VERTEX_GLSL = /* glsl */ `
#ifdef USE_FOG
out float vFogDepth;
#ifndef FOG_EXP2
uniform float fogNear;
${FOG_DISTANCE_GLSL}
#endif
#endif
`

/** Needs `relativePos` (from the camera) and `mvPosition`. */
export const BLOCK_FOG_VERTEX_GLSL = /* glsl */ `
#ifdef USE_FOG
#ifdef FOG_EXP2
    vFogDepth = -mvPosition.z;
#else
    vFogDepth = fogDistance(relativePos, fogNear);
#endif
#endif
`

/**
 * The same distance for three's own WebGL materials (entities, signs, the sky planes). Per pixel, as the sky planes are two huge triangles.
 * Changes three's shader chunks, so before the first material with fog is compiled. Exponential fog (menu background) stays as it was.
 */
export function installFogDistance(): void {
  const chunks = THREE.ShaderChunk
  chunks.fog_pars_vertex = /* glsl */ `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    varying float vFogDepth;
  #else
    varying vec3 vFogOffset;
  #endif
#endif
`
  chunks.fog_vertex = /* glsl */ `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    vFogDepth = - mvPosition.z;
  #else
    vFogOffset = transpose( mat3( viewMatrix ) ) * mvPosition.xyz;
  #endif
#endif
`
  chunks.fog_pars_fragment = /* glsl */ `
#ifdef USE_FOG
  uniform vec3 fogColor;
  #ifdef FOG_EXP2
    varying float vFogDepth;
    uniform float fogDensity;
  #else
    varying vec3 vFogOffset;
    uniform float fogNear;
    uniform float fogFar;
    ${FOG_DISTANCE_GLSL}
  #endif
#endif
`
  chunks.fog_fragment = /* glsl */ `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
  #else
    float fogFactor = smoothstep( fogNear, fogFar, fogDistance( vFogOffset, fogNear ) );
  #endif
  gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
#endif
`
}
