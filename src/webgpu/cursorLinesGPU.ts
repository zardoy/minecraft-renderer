import * as THREE from 'three/webgpu'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { Wireframe } from 'three/examples/jsm/lines/webgpu/Wireframe.js'
import type { CursorLines } from '../three/world/cursorLines'

export const cursorLinesWebGPU: CursorLines = {
  createGeometry: edges => new LineSegmentsGeometry().fromEdgesGeometry(edges),
  createMaterial: (color, width) => new THREE.Line2NodeMaterial({ color, linewidth: width }),
  // typed for WireframeGeometry2, whose only difference is how it is filled
  createMesh: (geometry, material) => new Wireframe(geometry as any, material as THREE.Line2NodeMaterial)
}
