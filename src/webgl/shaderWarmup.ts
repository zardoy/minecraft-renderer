import * as THREE from 'three'
import { LineMaterial, LineSegmentsGeometry, Wireframe } from 'three-stdlib'
import { PlayerObject } from 'skinview3d'
import { configurePlayerSkinMaterials } from '../lib/playerSkinMaterials'
import { BATCHED_LAYER, createPartsMaterial } from '../three/entity/batch/entityBatch'
import { PartsMesh } from '../three/entity/batch/partsMesh'
import { createEntityMaterial, createFixedNameTagMaterial, createNameTagSpriteMaterial } from '../three/entity/entityMaterials'

/**
 * Compiles ahead of time the shader variants of things that show up later in the world: dropped items, items held by mobs and
 * players, item frames (see itemMesh.ts), the block highlight outline (cursorBlock.ts). Without it the first such object that
 * comes into view compiles its programs inside that frame: 45-97 ms frames on an iPhone 14 Pro while looking around. The same for
 * entities: the first player that came into view compiled 6 programs (skin layers, held block, name tag, about 230 ms) and the first
 * armour or mob 2 more (57 ms) on a Mali-G57 phone. three.js caches programs by their parameters, so one hidden
 * object per material variant is enough. Variants also depend on the scene (fog, shadow map, tone mapping), so the compile runs
 * again when that changes; `compileAsync` uses KHR_parallel_shader_compile where the browser has it. The materials stay alive, so
 * their programs are not released (and compiled again) when the last real user disposes its material: the outline replaces its
 * LineMaterial on every colour / game mode change.
 */
export class ShaderWarmup {
  private lastSignature = ''
  private drawPending = false
  private target: THREE.WebGLRenderTarget | undefined
  private readonly group = new THREE.Group()
  private readonly texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  private readonly geometry = new THREE.BoxGeometry(1, 1, 0)
  private readonly skinnedGeometry = createSkinnedBox()
  private readonly blockGeometry = createColoredBox()
  /** Held blocks and blocks on the ground use the world's block material (with vertex colours): set by `update`. */
  private blockItemMesh: THREE.Mesh | undefined
  private readonly lineGeometry = new LineSegmentsGeometry().setPositions([0, 0, 0, 1, 1, 1])
  private readonly materials: THREE.Material[]
  private readonly parts: PartsMesh[] = []

  constructor() {
    this.texture.needsUpdate = true
    // the materials itemMesh.ts creates
    this.materials = [
      new THREE.MeshLambertMaterial({ map: this.texture, transparent: true, alphaTest: 0.1 }),
      new THREE.MeshLambertMaterial({ map: this.texture, transparent: true, alphaTest: 0.1, side: THREE.DoubleSide, forceSinglePass: true }),
      new THREE.MeshBasicMaterial({ color: 0x00_00_00 }),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, alphaTest: 0.1, side: THREE.DoubleSide, forceSinglePass: true })
    ]
    // entities receive and cast shadows (entities.ts), which is part of the program key while the shadow map is on
    for (const receiveShadow of [false, true]) {
      for (const material of this.materials) {
        const mesh = new THREE.Mesh(this.geometry, material)
        mesh.receiveShadow = receiveShadow
        mesh.castShadow = receiveShadow
        this.group.add(mesh)
      }
    }
    const spriteMaterial = new THREE.SpriteMaterial({ map: this.texture, transparent: true, alphaTest: 0.1 })
    this.materials.push(spriteMaterial)
    this.group.add(new THREE.Sprite(spriteMaterial))

    // entities: built with the same factories as the real ones, so the program keys match
    const nameTagSprite = createNameTagSpriteMaterial(this.texture)
    const nameTagFixed = createFixedNameTagMaterial(this.texture)
    this.materials.push(nameTagSprite, nameTagFixed)
    this.group.add(new THREE.Sprite(nameTagSprite), new THREE.Mesh(this.geometry, nameTagFixed))
    for (const receiveShadow of [false, true]) {
      // player skins: opaque layers with alpha test, the biased ones with the log depth patch (createPlayerObject.ts). Both with the skin
      // texture and without: a player that comes into view is drawn before its skin has loaded (that variant compiled 50-65 ms on a
      // Mali-G57 every time a player appeared, and was released again when the player left)
      const players = [true, false].map(withSkin => {
        const player = new PlayerObject()
        configurePlayerSkinMaterials(player)
        if (withSkin) player.skin.map = this.texture
        player.cape.visible = false
        player.elytra.visible = false
        return player
      })
      // mobs and armour: skinned meshes
      const mob = new THREE.SkinnedMesh(this.skinnedGeometry, createEntityMaterial())
      ;(mob.material as THREE.MeshLambertMaterial).map = this.texture
      const bone = new THREE.Bone()
      mob.add(bone)
      mob.bind(new THREE.Skeleton([bone]))
      for (const object of [...players, mob]) {
        object.traverse(child => {
          child.receiveShadow = receiveShadow
          child.castShadow = receiveShadow
          const { material } = child as THREE.Mesh
          for (const m of Array.isArray(material) ? material : material ? [material] : []) this.materials.push(m)
        })
        this.group.add(object)
      }
    }
    this.addBatchedEntities()
    // the block highlight outline (cursorBlock.ts): 96 ms frame on the iPhone when it compiled mid-game
    const lineMaterial = new LineMaterial({ color: 0x00_00_00, linewidth: 2 })
    this.materials.push(lineMaterial)
    this.group.add(new Wireframe(this.lineGeometry, lineMaterial))
  }

  /** What all entities are drawn with once their textures are loaded (entityBatch.ts). */
  private addBatchedEntities() {
    const player = new PlayerObject()
    configurePlayerSkinMaterials(player)
    const { layer1Material, layer1MaterialBiased, layer2Material, layer2MaterialBiased } = player.skin as unknown as Record<string, THREE.MeshLambertMaterial>
    const { position, normal, uv } = this.geometry.attributes
    const shape = { positions: position!.array, normals: normal!.array, uvs: uv!.array as Float32Array, indices: this.geometry.index!.array }
    const mob = new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, alphaTest: 0.1 })
    for (const material of [createEntityMaterial(), mob, layer1Material!, layer1MaterialBiased!, layer2Material!, layer2MaterialBiased!]) {
      const parts = new PartsMesh(createPartsMaterial(material, this.texture))
      const part = new THREE.Mesh()
      part.layers.set(BATCHED_LAYER)
      this.group.add(part, parts.mesh)
      parts.add(part, part, shape)
      parts.update()
      this.parts.push(parts)
    }
  }

  /** Once per frame before rendering the scene: compiles when the scene state the variants depend on changed (and the first time). */
  update(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, blockMaterial?: THREE.Material) {
    if (blockMaterial && this.blockItemMesh?.material !== blockMaterial) {
      if (this.blockItemMesh) this.group.remove(this.blockItemMesh)
      this.blockItemMesh = new THREE.Mesh(this.blockGeometry, blockMaterial)
      this.group.add(this.blockItemMesh)
    }
    const fog = scene.fog ? ((scene.fog as THREE.FogExp2).isFogExp2 ? 'exp2' : 'linear') : 'none'
    const signature = `${renderer.shadowMap.enabled}|${renderer.shadowMap.type}|${fog}|${renderer.toneMapping}|${renderer.outputColorSpace}|${blockMaterial?.uuid}`
    if (signature !== this.lastSignature) {
      this.lastSignature = signature
      this.drawPending = false
      const compiled = signature
      renderer
        .compileAsync(this.group, camera, scene)
        .then(() => {
          if (this.lastSignature === compiled) this.drawPending = true
        })
        .catch(() => {})
      return
    }
    if (this.drawPending) {
      this.drawPending = false
      this.drawOnce(renderer, scene, camera)
    }
  }

  /**
   * A compiled program still cost 3-50 ms on its first draw on a Mali-G57 phone (the driver finishes its work there), so once the
   * programs are ready the warmup objects are drawn once into a 1x1 target: with the world scene's lights and fog, everything else hidden.
   */
  private drawOnce(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    this.target ??= new THREE.WebGLRenderTarget(1, 1)
    // the group sits at the origin, wherever the camera looks
    this.group.traverse(object => {
      object.frustumCulled = false
    })
    const hidden: THREE.Object3D[] = []
    for (const child of scene.children) {
      if (child.visible && !(child as THREE.Light).isLight) {
        child.visible = false
        hidden.push(child)
      }
    }
    const { autoUpdate, needsUpdate } = renderer.shadowMap
    const previousTarget = renderer.getRenderTarget()
    // the shadow map keeps its contents: only the program variants with shadows matter here
    renderer.shadowMap.autoUpdate = false
    renderer.shadowMap.needsUpdate = false
    scene.add(this.group)
    try {
      renderer.setRenderTarget(this.target)
      renderer.render(scene, camera)
    } finally {
      renderer.setRenderTarget(previousTarget)
      scene.remove(this.group)
      renderer.shadowMap.autoUpdate = autoUpdate
      renderer.shadowMap.needsUpdate = needsUpdate
      for (const child of hidden) child.visible = true
    }
  }

  dispose() {
    for (const material of this.materials) material.dispose()
    for (const parts of this.parts) parts.dispose()
    this.geometry.dispose()
    this.skinnedGeometry.dispose()
    this.blockGeometry.dispose()
    this.lineGeometry.dispose()
    this.texture.dispose()
    this.target?.dispose()
  }
}

/** A box with bone weights, for the skinned-mesh program variant. */
function createSkinnedBox() {
  const geometry = new THREE.BoxGeometry(1, 1, 1)
  const count = geometry.getAttribute('position').count
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4))
  const weights = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) weights[i * 4] = 1
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4))
  return geometry
}

/** A box with vertex colours, like block models rendered with the world's block material. */
function createColoredBox() {
  const geometry = new THREE.BoxGeometry(1, 1, 1)
  const count = geometry.getAttribute('position').count
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(count * 3).fill(1), 3))
  return geometry
}
