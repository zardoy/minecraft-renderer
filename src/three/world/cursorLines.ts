import type * as THREE from 'three'
import { LineMaterial, LineSegmentsGeometry, Wireframe } from 'three-stdlib'

/** Lines wider than a pixel. three implements them once per renderer (GLSL and TSL), hence the indirection. */
export type CursorLines = {
  createGeometry(edges: THREE.EdgesGeometry): THREE.BufferGeometry
  /** `width` in CSS pixels (three-stdlib's Wireframe sets the material's resolution to the CSS size of the viewport before each draw). */
  createMaterial(color: number, width: number): THREE.Material
  createMesh(geometry: THREE.BufferGeometry, material: THREE.Material): THREE.Mesh
}

export const cursorLinesWebGL: CursorLines = {
  createGeometry: edges => new LineSegmentsGeometry().fromEdgesGeometry(edges),
  createMaterial: (color, width) => new LineMaterial({ color, linewidth: width }),
  createMesh: (geometry, material) => new Wireframe(geometry as LineSegmentsGeometry, material as LineMaterial)
}
