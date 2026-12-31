/**
 * Sign texts, player heads and banner cloth: what the mesh of a section does not have, because it depends on the block's own data (NBT).
 * The mesh workers tell where they are, the world view what is on them (asked for with every mesh of the section, and it tells about
 * changes by itself). For both renderers: each puts the group of a section into its scene and decides when it is visible.
 */

import * as nbt from 'prismarine-nbt'
import * as THREE from 'three'
import { Vec3 } from 'vec3'
import { BlockEntityLightRegistry } from '../lib/blockEntityLightRegistry'
import type { BannerMeta, BlockEntityMetadata, HeadMeta, SignMeta } from '../mesher-shared/blockEntityMetadata'
import type { WorldRendererThree } from '../webgl/worldRendererThree'
import { createBannerMesh, getBannerTexture, releaseBannerTexture } from './bannerRenderer'
import { armorModel } from './entity/armorModels'
import { type EntityMeshHost, getMesh } from './entity/EntityMesh'
import { disposeAllSignTextures, getSignTexture, releaseSignTexture } from './signTextureCache'
import { disposeObject } from './threeJsUtils'

export type BlockEntityHost = EntityMeshHost &
  Pick<WorldRendererThree, 'sceneOrigin' | 'version' | 'worldRendererConfig'> & {
    /** Answered with `setData`, at once or later. */
    requestBlockEntities(positions: string[]): void
  }

type Spot = { posKey: string } & ({ kind: 'sign'; meta: SignMeta } | { kind: 'head'; meta: HeadMeta } | { kind: 'banner'; meta: BannerMeta })

type Placed = Spot & {
  /** Block data as it came, and the same to compare: a renderer in a worker gets a new copy every time. */
  data?: unknown
  content?: string
  /** `object` was made for something else that was here, it stays until the data for the new one is there. */
  isOutdated: boolean
  object?: THREE.Object3D
  release?: () => void
}

type Section = { group: THREE.Group; placed: Map<string, Placed> }

/**
 * How far (blocks) the sign text plane floats in front of the board's face. It has to be clear of the depth noise between the text
 * mesh and the block shaders (both write the logarithmic depth, and the values differ by a position dependent amount): with 0.0001
 * the text was hidden by its own board at about a third of the player positions (measured over 60 random positions near a sign: 19
 * with hidden text, up to all 6 signs at once; 0 with 0.0011). 0.004 is about 1/16 of a texel: not visible, even at grazing angles.
 */
const SIGN_TEXT_DEPTH_GAP = 0.004

const angle = (rotation: number, isWall: boolean) => -THREE.MathUtils.degToRad(rotation * (isWall ? 90 : 45 / 2))

const sectionOf = (posKey: string) =>
  posKey
    .split(',')
    .map(part => Math.floor(Number(part) / 16) * 16)
    .join(',')

/** What it looks like apart from the block's data. The light is not part of it, that is only a colour. */
const lookOf = ({ kind, meta }: Spot) =>
  [kind, meta.isWall, meta.rotation, kind === 'sign' && meta.isHanging, kind === 'banner' && (meta as BannerMeta).blockName].join('|')

function spotsOf(found: BlockEntityMetadata | undefined): Spot[] {
  if (!found) return []
  return [
    ...Object.entries(found.signs).map(([posKey, meta]) => ({ kind: 'sign' as const, posKey, meta })),
    ...Object.entries(found.heads).map(([posKey, meta]) => ({ kind: 'head' as const, posKey, meta })),
    ...Object.entries(found.banners).map(([posKey, meta]) => ({ kind: 'banner' as const, posKey, meta }))
  ]
}

export class BlockEntityObjects {
  /** Banners are drawn with the light of their block. */
  readonly lights = new BlockEntityLightRegistry()
  private readonly sections = new Map<string, Section>()

  constructor(private readonly host: BlockEntityHost) {}

  /** By section key. */
  get groups(): ReadonlyMap<string, { group: THREE.Group }> {
    return this.sections
  }

  /** A section has a new mesh. Answers with the group to have in the scene, the same one as long as there is something in it. */
  showSection(sectionKey: string, found: BlockEntityMetadata | undefined): THREE.Group | undefined {
    const spots = spotsOf(found)
    if (spots.length === 0) {
      this.removeSection(sectionKey)
      return undefined
    }
    let section = this.sections.get(sectionKey)
    if (!section) {
      section = { group: new THREE.Group(), placed: new Map() }
      section.group.name = 'blockEntities'
      section.group.matrixAutoUpdate = false
      this.sections.set(sectionKey, section)
    }

    const before = section.placed
    section.placed = new Map()
    for (const spot of spots) {
      const old = before.get(spot.posKey)
      before.delete(spot.posKey)
      const placed: Placed = { ...old, ...spot, isOutdated: !old || old.isOutdated || lookOf(old) !== lookOf(spot) }
      section.placed.set(spot.posKey, placed)
      if (!placed.isOutdated) this.light(placed)
    }
    for (const gone of before.values()) this.disposeObject(gone)

    // last: the answer may come during the call
    this.host.requestBlockEntities(spots.map(({ posKey }) => posKey))
    return section.group
  }

  /** Block data by position ("x,y,z"), `undefined` for none. */
  setData(data: Record<string, unknown>): void {
    for (const [posKey, tag] of Object.entries(data)) {
      const section = this.sections.get(sectionOf(posKey))
      const placed = section?.placed.get(posKey)
      if (!placed || (!placed.isOutdated && placed.data === tag)) continue
      const simple = tag ? nbt.simplify(tag as nbt.NBT) : undefined
      const content = JSON.stringify(simple, (_key, value) => (typeof value === 'bigint' ? String(value) : value))
      const isSame = !placed.isOutdated && placed.content === content
      placed.data = tag
      if (isSame) continue
      placed.content = content
      placed.isOutdated = false

      const old = { ...placed }
      placed.object = undefined
      placed.release = undefined
      try {
        if (simple) this.make(placed, simple)
      } catch (err) {
        console.error(`[renderer] could not draw the ${placed.kind} at ${posKey}:`, err)
      }
      if (placed.object) section!.group.add(placed.object)
      // after the new one, which may use the same texture
      this.disposeObject(old)
    }
  }

  removeSection(sectionKey: string): void {
    const section = this.sections.get(sectionKey)
    if (!section) return
    this.sections.delete(sectionKey)
    for (const placed of section.placed.values()) this.disposeObject(placed)
    section.group.removeFromParent()
  }

  clear(): void {
    for (const sectionKey of [...this.sections.keys()]) this.removeSection(sectionKey)
  }

  dispose(): void {
    this.clear()
    disposeAllSignTextures()
  }

  private disposeObject({ kind, object, release }: Placed): void {
    if (!object) return
    release?.()
    this.host.sceneOrigin.removeAndUntrackAll(object)
    object.removeFromParent()
    // the textures of signs and banners are shared (released above), a skin belongs to its head
    disposeObject(object, kind === 'head')
  }

  private make(placed: Placed, data: any): void {
    const [x, y, z] = placed.posKey.split(',').map(Number) as [number, number, number]
    const position = new Vec3(x, y, z)
    if (placed.kind === 'sign') this.makeSign(placed, placed.meta, position, data)
    else if (placed.kind === 'head') placed.object = this.makeHead(placed.meta, position, data)
    else this.makeBanner(placed, placed.meta, position, data)
  }

  private makeSign(placed: Placed, { isWall, isHanging, rotation }: SignMeta, position: Vec3, data: any): void {
    const texture = getSignTexture(this.host, data, isHanging)
    if (!texture) return
    placed.release = () => releaseSignTexture(texture)

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: texture, transparent: true }))
    mesh.renderOrder = 999
    const lineHeight = 7 / 16
    const scale = isHanging ? 1.3 : 1
    mesh.scale.set(scale, lineHeight * scale, scale)
    const thickness = (isHanging ? 2 : 1.5) / 16
    const wallSpacing = 0.25 / 16
    if (isWall && !isHanging) mesh.position.set(0, 0, -0.5 + thickness + wallSpacing + SIGN_TEXT_DEPTH_GAP)
    else mesh.position.set(0, 0, thickness / 2 + SIGN_TEXT_DEPTH_GAP)

    const group = new THREE.Group()
    group.rotation.set(0, angle(rotation, isWall), 0)
    group.add(mesh)
    const height = (isHanging ? 10 : 8) / 16
    const heightOffset = (isHanging ? 0 : isWall ? 4.333 : 9.333) / 16
    this.place(group, position.x + 0.5, position.y + height / 2 + heightOffset, position.z + 0.5)
    placed.object = group
  }

  private makeHead({ isWall, rotation }: HeadMeta, position: Vec3, data: any): THREE.Object3D | undefined {
    const encoded: string | undefined = data.SkullOwner
      ? data.SkullOwner.Properties?.textures?.[0]?.Value
      : data.profile?.properties?.find((property: any) => property.name === 'textures')?.value
    if (!encoded) return undefined
    let skinUrl = JSON.parse(Buffer.from(encoded, 'base64').toString()).textures?.SKIN?.url
    const { skinTexturesProxy } = this.host.worldRendererConfig
    if (skinTexturesProxy) skinUrl = skinUrl?.replace(/^https?:\/\/textures\.minecraft\.net\//, skinTexturesProxy)

    const mesh = getMesh(this.host, skinUrl, armorModel.head as any)
    if (isWall) mesh.position.set(0, 0.3125, 0.3125)
    // the model is a helmet, which sits higher than a block
    mesh.position.y -= 23 / 16
    const group = new THREE.Group()
    group.add(mesh)
    this.host.sceneOrigin.track(group)
    group.position.set(position.x + 0.5, position.y + 0.045, position.z + 0.5)
    group.rotation.set(0, angle(rotation, isWall), 0)
    group.scale.set(0.8, 0.8, 0.8)
    return group
  }

  private makeBanner(placed: Placed, { isWall, rotation, blockName }: BannerMeta, position: Vec3, data: any): void {
    const texture = getBannerTexture(blockName, data)
    if (!texture) return
    const banner = createBannerMesh(position, rotation, isWall, texture)
    const { x, y, z } = banner.position
    this.place(banner, x, y, z)
    placed.object = banner
    placed.release = () => {
      this.lights.unregister(banner.bannerMaterial!)
      releaseBannerTexture(texture)
    }
    this.light(placed)
  }

  private light(placed: Placed): void {
    if (placed.kind !== 'banner' || !placed.object) return
    const { bannerMaterial: material } = placed.object as ReturnType<typeof createBannerMesh>
    const { blockLightNorm = 0, skyLightNorm = 1 } = placed.meta
    this.lights.unregister(material!)
    this.lights.register({ material: material!, blockLightNorm, skyLightNorm })
  }

  /** It never moves: the matrices are computed now and when the scene origin moves, not in every frame. */
  private place(group: THREE.Group, x: number, y: number, z: number): void {
    for (const child of group.children) {
      child.matrixAutoUpdate = false
      child.updateMatrix()
    }
    group.matrixAutoUpdate = false
    this.host.sceneOrigin.track(group, { updateMatrix: true })
    group.position.set(x, y, z)
  }
}
