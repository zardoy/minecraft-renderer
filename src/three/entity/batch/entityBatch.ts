/**
 * Draws the meshes of all entities (mobs, players, armour) together. The entities keep their objects, and everything that moves or
 * colours them works on those as before: only the drawing is done here, with the matrices they have at the end of the frame.
 *
 * What does not fit in (a texture of its own size, glass-like pictures, models with their own materials) still draws itself.
 */

import * as THREE from 'three'
import { EntityPictures } from './entityPictures'
import { partShape } from './partShape'
import { type DrawnPart, PartsMesh } from './partsMesh'

/** The camera does not show this layer: meshes that are drawn here are on it. A ray can still ask for it. */
export const BATCHED_LAYER = 30
/** Entities with more pictures than fit: some draw themselves, it is not all done again and again. */
const EMPTY_PICTURES_EVERY_MS = 10_000
const ALPHA_TEST = 0.1

type EntityMaterial = THREE.MeshLambertMaterial | THREE.MeshBasicMaterial

/** A mesh of an entity, and what it looked like when it was decided how it is drawn. */
type Part = {
  mesh: THREE.Mesh
  material: THREE.Material
  materialVersion: number
  map: THREE.Texture | null
  mapVersion: number
  uvVersion: number
  drawn?: { part: DrawnPart; by: PartsMesh; kind: string }
}

type Root = { parts: Map<THREE.Mesh, Part>; isChanged: boolean }

const uvVersionOf = (mesh: THREE.Mesh) => (mesh.geometry.attributes.uv as THREE.BufferAttribute | undefined)?.version ?? 0

const isEntityMaterial = (material: THREE.Material | THREE.Material[]): material is EntityMaterial =>
  material instanceof THREE.MeshLambertMaterial || material instanceof THREE.MeshBasicMaterial

/** Materials with the same answer draw the same, but for the picture and the colour. */
const kindOf = (material: EntityMaterial) =>
  [
    material.type,
    material.side,
    material.polygonOffset && `${material.polygonOffsetFactor} ${material.polygonOffsetUnits}`,
    material.onBeforeCompile === THREE.Material.prototype.onBeforeCompile ? '' : material.onBeforeCompile.toString(),
    material.fog
  ].join('|')

const canBatch = (material: EntityMaterial) =>
  material.opacity === 1 &&
  material.visible &&
  material.colorWrite &&
  material.depthWrite &&
  material.depthTest &&
  material.blending === THREE.NormalBlending &&
  !material.wireframe

/** Drawn at its own time (boats and the water in them), or has work to do when it is drawn (animated models). */
const isSpecial = (mesh: THREE.Mesh) => mesh.renderOrder !== 0 || mesh.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender

/** Name tags, held items and maps have pictures that are big, or change often. */
const isNotBody = ({ name }: THREE.Object3D) => name === 'nametag' || name === 'debug' || name.startsWith('custom_item_') || name.startsWith('map_')

function findMeshes(object: THREE.Object3D, found: Set<THREE.Mesh>): void {
  if (isNotBody(object)) return
  if (object instanceof THREE.Mesh && isEntityMaterial(object.material) && !isSpecial(object)) found.add(object)
  for (const child of object.children) findMeshes(child, found)
}

/** For many entities at once, like `material`. */
export function createPartsMaterial(material: EntityMaterial, map: THREE.Texture): EntityMaterial {
  const all = material.clone()
  all.userData = {}
  all.map = map
  all.color.setRGB(1, 1, 1)
  all.vertexColors = true
  // pixels are there or not: no need to draw them from back to front
  all.transparent = false
  all.alphaTest = ALPHA_TEST
  all.onBeforeCompile = material.onBeforeCompile
  return all
}

export class EntityBatch {
  private readonly roots = new Map<THREE.Object3D, Root>()
  private readonly meshes = new Map<string, PartsMesh>()
  private readonly pictures = new EntityPictures()
  private emptiedAt = Number.NEGATIVE_INFINITY

  constructor(private readonly getScene: () => THREE.Scene) {}

  /** The entity is new, or may have other meshes than before. */
  changed(root: THREE.Object3D): void {
    const known = this.roots.get(root)
    if (known) known.isChanged = true
    else this.roots.set(root, { parts: new Map(), isChanged: true })
  }

  /** Something below an entity did. */
  changedInside(object: THREE.Object3D): void {
    for (let current: THREE.Object3D | null = object; current; current = current.parent) {
      if (!this.roots.has(current)) continue
      this.changed(current)
      return
    }
  }

  remove(root: THREE.Object3D): void {
    for (const part of this.roots.get(root)?.parts.values() ?? []) this.drawItself(part)
    this.roots.delete(root)
  }

  clear(): void {
    for (const root of this.roots.keys()) this.remove(root)
    this.pictures.clear()
  }

  dispose(): void {
    this.clear()
    for (const mesh of this.meshes.values()) mesh.dispose()
    this.meshes.clear()
    this.pictures.atlas.dispose()
  }

  /** Once per frame, when the entities have their colours. */
  update(): void {
    for (const [root, known] of this.roots) {
      // it gets its colours when it is visible again
      if (!known.isChanged && !root.visible) continue
      if (known.isChanged) this.findParts(root, known)
      for (const part of known.parts.values()) this.updatePart(root, part)
    }
    for (const mesh of this.meshes.values()) mesh.update()
    if (this.pictures.isFull && performance.now() - this.emptiedAt > EMPTY_PICTURES_EVERY_MS) this.emptyPictures()
  }

  private findParts(root: THREE.Object3D, known: Root): void {
    known.isChanged = false
    const found = new Set<THREE.Mesh>()
    findMeshes(root, found)
    for (const [mesh, part] of known.parts) {
      if (found.has(mesh)) continue
      this.drawItself(part)
      known.parts.delete(mesh)
    }
    for (const mesh of found) {
      if (known.parts.has(mesh)) continue
      known.parts.set(mesh, { mesh, material: mesh.material as THREE.Material, materialVersion: -1, map: null, mapVersion: -1, uvVersion: -1 })
    }
  }

  private updatePart(root: THREE.Object3D, part: Part): void {
    const { mesh } = part
    const material = mesh.material as EntityMaterial
    const { map } = material
    const uvVersion = uvVersionOf(mesh)
    if (map !== part.map || (map && map.version !== part.mapVersion) || uvVersion !== part.uvVersion) {
      this.decide(root, part, material)
    } else if (material !== part.material || material.version !== part.materialVersion) {
      // it flashes red with a copy of its material when it is hit
      if (!part.drawn || !canBatch(material) || kindOf(material) !== part.drawn.kind) this.decide(root, part, material)
    }
    part.material = material
    part.materialVersion = material.version
    part.map = map
    part.mapVersion = map?.version ?? 0
    part.uvVersion = uvVersion
    part.drawn?.by.setColor(part.drawn.part, material.color)
  }

  private decide(root: THREE.Object3D, part: Part, material: EntityMaterial): void {
    this.drawItself(part)
    const { mesh } = part
    const { map } = material
    if (!map || !canBatch(material)) return
    const picture = this.pictures.get(map)
    if (!picture || (picture.isSoft && material.transparent)) return
    const shape = partShape(mesh, map, picture.place)
    if (!shape) return
    const kind = kindOf(material)
    const by = this.meshFor(kind, material)
    part.drawn = { part: by.add(mesh, root, shape), by, kind }
    mesh.layers.set(BATCHED_LAYER)
  }

  private drawItself(part: Part): void {
    if (!part.drawn) return
    part.drawn.by.remove(part.drawn.part)
    part.drawn = undefined
    part.mesh.layers.set(0)
  }

  private meshFor(kind: string, material: EntityMaterial): PartsMesh {
    let found = this.meshes.get(kind)
    if (!found) {
      found = new PartsMesh(createPartsMaterial(material, this.pictures.atlas.texture))
      this.meshes.set(kind, found)
      this.getScene().add(found.mesh)
    }
    return found
  }

  /** Those of entities that are gone make room. */
  private emptyPictures(): void {
    this.emptiedAt = performance.now()
    for (const { parts } of this.roots.values()) {
      for (const part of parts.values()) {
        this.drawItself(part)
        part.map = null
        part.mapVersion = -1
      }
    }
    this.pictures.clear()
  }
}
