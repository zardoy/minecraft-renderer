import * as THREE from 'three/webgpu'
import { instancedBufferAttribute, materialPointSize, positionView, reference, screenDPR, uniform, vec3, vec4, viewportSize } from 'three/tsl'

const perSprite = (attribute: THREE.BufferAttribute) => {
  // three's node only takes the step per instance from this flag, not from having been made by `instancedBufferAttribute`
  ;(attribute as unknown as { isInstancedBufferAttribute: boolean }).isInstancedBufferAttribute = true
  return instancedBufferAttribute<'vec3'>(attribute, 'vec3')
}

/**
 * Draws `THREE.Points` as on WebGL. WebGPU has no point size, every point would be one pixel: this hides the points and adds one instanced
 * sprite to them that reads the same position and colour buffers and the same material, so the scene keeps changing only its `Points`.
 */
export function drawPointsAsSprites(points: THREE.Points): THREE.Sprite {
  const { position, color } = points.geometry.attributes as Record<string, THREE.BufferAttribute | undefined>
  const source = points.material as THREE.PointsMaterial

  const material = new THREE.PointsNodeMaterial({
    transparent: source.transparent,
    depthWrite: source.depthWrite,
    depthTest: source.depthTest,
    blending: source.blending
  })
  // see-through objects are sorted by where they are: for points three takes the middle of the cloud, for a sprite its position
  points.geometry.computeBoundingSphere()
  const { center } = points.geometry.boundingSphere!
  material.positionNode = perSprite(position!).sub(uniform(center))
  const tint = vec3(reference('color', 'color', source) as unknown as THREE.Node<'vec3'>)
  material.colorNode = vec4(source.vertexColors && color ? tint.mul(perSprite(color)) : tint, 1)
  material.opacityNode = reference('opacity', 'float', source)
  // the size from WebGL's point shader, but never below one pixel, where WebGL stops too and a quad would flicker in and out
  material.size = source.size
  material.sizeAttenuation = false
  const pixels = source.sizeAttenuation ? materialPointSize.mul(viewportSize.y.div(2)).div(positionView.z.negate()) : materialPointSize.mul(screenDPR)
  material.sizeNode = pixels.max(1).div(screenDPR)

  const sprite = new THREE.Sprite(material as unknown as THREE.SpriteMaterial)
  sprite.position.copy(center)
  sprite.count = position!.count
  sprite.frustumCulled = false
  sprite.renderOrder = points.renderOrder
  source.visible = false
  points.add(sprite)
  return sprite
}
