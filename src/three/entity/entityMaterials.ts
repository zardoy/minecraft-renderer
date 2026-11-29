import * as THREE from 'three'

// Materials of entity parts, shared with shaderWarmup.ts: it compiles their shader programs ahead of time, so they must be created the
// same way (three.js reuses a program only when every material parameter that goes into its key matches).

// SINGLE_PASS_NOTE: three.js draws a transparent double-sided material in two passes (back faces, then front faces) and marks it as
// changed before each pass, so it recomputes the program parameters twice per frame for every such object: 28 % of all main-thread
// allocations on a Mali-G57 phone came from that for one held item. These are alpha-cutout textures (alphaTest), drawn the same in one pass.

/** Mob and armour models (EntityMesh.ts). */
export const createEntityMaterial = () => new THREE.MeshLambertMaterial({ transparent: true, alphaTest: 0.1, side: THREE.DoubleSide, forceSinglePass: true })

/** Name tags that turn to the camera (entities.ts). */
export const createNameTagSpriteMaterial = (map: THREE.Texture | null) => new THREE.SpriteMaterial({ map })

/** Name tags with a fixed rotation (entities.ts). */
export const createFixedNameTagMaterial = (map: THREE.Texture | null) => new THREE.MeshBasicMaterial({ map, transparent: true })
