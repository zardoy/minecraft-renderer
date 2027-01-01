/**
 * Sign texts, player heads and banner patterns: what the mesh of a section does not have, because it depends on the block's own data
 * (NBT). The mesh workers tell where they are, the world view what is on them (asked for with every mesh of the section, and it tells
 * about changes by itself). For both renderers: each puts the group of a section into its scene and decides when it is visible.
 *
 * Everything in a section is one mesh, and all pictures (letters, skins, cloths) are in one texture.
 */

import * as nbt from 'prismarine-nbt'
import PrismarineChatLoader from 'prismarine-chat'
import * as THREE from 'three'
import type { BannerMeta, BlockEntityMetadata, HeadMeta, SignMeta } from '../../mesher-shared/blockEntityMetadata'
import type { WorldRendererThree } from '../../webgl/worldRendererThree'
import { bannerLayers, drawCloth } from './bannerCloth'
import { BlockEntityLights } from './blockEntityLights'
import { bannerQuads, headQuads, signQuads, type TextTools } from './blockEntityQuads'
import { cropped, Images } from './images'
import { Letters } from './letters'
import { type Picture, PictureAtlas } from './pictureAtlas'
import type { QuadList } from './quadList'

export type BlockEntityHost = Pick<WorldRendererThree, 'sceneOrigin' | 'version' | 'worldRendererConfig'> & {
  /** Answered with `setData`, at once or later. */
  requestBlockEntities(positions: string[]): void
}

type Spot = { posKey: string } & ({ kind: 'sign'; meta: SignMeta } | { kind: 'head'; meta: HeadMeta } | { kind: 'banner'; meta: BannerMeta })

type Placed = Spot & {
  /** Block data as it came, and the same to compare: a renderer in a worker gets a new copy every time. */
  data?: unknown
  content?: string
  /** `quads` are of something else that was here, they stay until the data for the new one is there. */
  isOutdated: boolean
  quads?: QuadList
  /** `quads` have to be made from `content`. */
  isChanged?: boolean
  /** For a picture. */
  isWaiting?: boolean
}

type Section = {
  group: THREE.Group
  origin: THREE.Vector3
  /** "x,z" */
  chunkKey: string
  placed: Map<string, Placed>
  mesh?: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>
}

/** How long one frame may take to make meshes. The first letters of a font take longest. */
const FRAME_BUDGET_MS = 2
/** More pictures at once than the atlas can hold: some are not drawn, it is not emptied again and again. */
const EMPTY_ATLAS_EVERY_MS = 10_000

const partsOf = (posKey: string) => posKey.split(',').map(Number) as [number, number, number]

const sectionOf = (posKey: string) =>
  partsOf(posKey)
    .map(part => Math.floor(part / 16) * 16)
    .join(',')

/** What it looks like apart from the block's data. The light is not part of it, that is only a colour. */
const lookOf = ({ kind, meta }: Spot) => [kind, meta.isWall, meta.rotation, kind === 'sign' && meta.isHanging].join('|')

function spotsOf(found: BlockEntityMetadata | undefined): Spot[] {
  if (!found) return []
  return [
    ...Object.entries(found.signs).map(([posKey, meta]) => ({ kind: 'sign' as const, posKey, meta })),
    ...Object.entries(found.heads).map(([posKey, meta]) => ({ kind: 'head' as const, posKey, meta })),
    ...Object.entries(found.banners).map(([posKey, meta]) => ({ kind: 'banner' as const, posKey, meta }))
  ]
}

/** The address of the skin of a player head. */
function skinOf(data: any): string | undefined {
  const encoded: string | undefined = data.SkullOwner
    ? data.SkullOwner.Properties?.textures?.[0]?.Value
    : data.profile?.properties?.find((property: any) => property.name === 'textures')?.value
  const url: string | undefined = encoded && JSON.parse(Buffer.from(encoded, 'base64').toString()).textures?.SKIN?.url
  // the data says http, which a page on https may not load
  return url?.replace(/^http:\/\/textures\.minecraft\.net\//, 'https://textures.minecraft.net/')
}

/** The head of a skin, and the layer over it. */
const headOf = (skin: Picture) => cropped(skin, 0, 0, skin.width, skin.width / 4)

export class BlockEntityObjects {
  readonly lights = new BlockEntityLights()
  private readonly sections = new Map<string, Section>()
  /** Waiting for a new mesh, or only for other light on the one it has. */
  private readonly changed = new Map<Section, 'mesh' | 'light'>()
  private readonly atlas = new PictureAtlas()
  private readonly images = new Images(() => this.pictureLoaded())
  private readonly letters = new Letters(this.atlas, this.images)
  private readonly material = new THREE.MeshBasicMaterial({ map: this.atlas.texture, vertexColors: true, transparent: true, alphaTest: 0.1 })
  private textTools?: TextTools
  private isAtlasFull = false
  private atlasEmptied = -Infinity
  private lightRevision = 0

  constructor(private readonly host: BlockEntityHost) {}

  /** By section key. Without children where there is nothing to draw. */
  get groups(): ReadonlyMap<string, Pick<Section, 'group' | 'origin' | 'chunkKey'>> {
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
      const [x, y, z] = partsOf(sectionKey)
      section = { group: new THREE.Group(), origin: new THREE.Vector3(x, y, z), chunkKey: `${x},${z}`, placed: new Map() }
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
      const isLitOtherwise = old?.meta.blockLightNorm !== spot.meta.blockLightNorm || old.meta.skyLightNorm !== spot.meta.skyLightNorm
      if (placed.quads && isLitOtherwise) this.sectionChanged(section, 'light')
    }
    for (const gone of before.values()) if (gone.quads) this.sectionChanged(section)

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
      placed.isChanged = true
      this.sectionChanged(section!)
    }
  }

  /** Once per frame: makes the meshes of what changed. */
  update(): void {
    if (this.lightRevision !== this.lights.revision) {
      this.lightRevision = this.lights.revision
      for (const section of this.sections.values()) if (section.mesh) this.sectionChanged(section, 'light')
    }
    if (this.changed.size === 0) return
    const end = performance.now() + FRAME_BUDGET_MS
    for (const [section, change] of this.changed) {
      if (change === 'light') this.writeColors(section)
      else this.make(section)
      if (this.isAtlasFull) break
      this.changed.delete(section)
      if (performance.now() > end) return
    }
    if (this.isAtlasFull) this.remakeAll()
  }

  removeSection(sectionKey: string): void {
    const section = this.sections.get(sectionKey)
    if (!section) return
    this.sections.delete(sectionKey)
    this.changed.delete(section)
    this.removeMesh(section)
    section.group.removeFromParent()
  }

  clear(): void {
    for (const sectionKey of [...this.sections.keys()]) this.removeSection(sectionKey)
    this.emptyAtlas()
    this.images.clear()
  }

  dispose(): void {
    this.clear()
    this.atlas.dispose()
    this.material.dispose()
  }

  private sectionChanged(section: Section, change: 'mesh' | 'light' = 'mesh'): void {
    if (this.changed.get(section) !== 'mesh') this.changed.set(section, change)
  }

  private pictureLoaded(): void {
    for (const section of this.sections.values()) {
      for (const placed of section.placed.values()) {
        if (!placed.isWaiting) continue
        placed.isChanged = true
        this.sectionChanged(section)
      }
    }
  }

  private emptyAtlas(): void {
    this.atlas.clear()
    this.letters.clear()
    this.isAtlasFull = false
  }

  /** Pictures of things that are long gone took the room of new ones. */
  private remakeAll(): void {
    this.emptyAtlas()
    this.atlasEmptied = performance.now()
    for (const section of this.sections.values()) {
      for (const placed of section.placed.values()) if (placed.content) placed.isChanged = true
      // all in this frame: the old meshes show other pictures now
      this.make(section)
    }
    this.changed.clear()
    this.isAtlasFull = false
  }

  private make(section: Section): void {
    for (const placed of section.placed.values()) {
      if (!placed.isChanged) continue
      placed.isChanged = false
      placed.isWaiting = false
      try {
        placed.quads = placed.content ? this.quadsOf(placed, JSON.parse(placed.content), section.origin) : undefined
      } catch (err) {
        placed.quads = undefined
        console.error(`[renderer] could not draw the ${placed.kind} at ${placed.posKey}:`, err)
      }
    }
    this.makeMesh(section)
  }

  private quadsOf(placed: Placed, data: any, origin: THREE.Vector3): QuadList | undefined {
    const at = new THREE.Vector3(...partsOf(placed.posKey)).sub(origin)
    if (placed.kind === 'sign') {
      this.textTools ??= { letters: this.letters, atlas: this.atlas, Chat: PrismarineChatLoader(this.host.version) }
      this.letters.isWaiting = false
      const quads = signQuads(at, placed.meta, data, this.textTools)
      if (this.letters.isFull) this.noteFull()
      placed.isWaiting = this.letters.isWaiting
      // not one letter after the other
      return placed.isWaiting ? placed.quads : quads
    }
    if (placed.kind === 'head') {
      let url = skinOf(data)
      const { skinTexturesProxy } = this.host.worldRendererConfig
      if (skinTexturesProxy) url = url?.replace(/^https?:\/\/textures\.minecraft\.net\//, skinTexturesProxy)
      const place = url && this.placeOf(placed, `skin ${url}`, () => this.images.get(url, headOf))
      return place ? headQuads(at, placed.meta, place) : undefined
    }
    const layers = bannerLayers(data)
    if (layers.length === 0) return undefined
    const name = layers.map(({ pattern, color }) => `${pattern} ${color}`).join()
    const place = this.placeOf(placed, `cloth ${name}`, () => drawCloth(layers, this.images))
    return place && bannerQuads(at, placed.meta, place)
  }

  private placeOf(placed: Placed, key: string, draw: () => { picture?: Picture; isLoading: boolean }) {
    const known = this.atlas.get(key)
    if (known) return known
    const { picture, isLoading } = draw()
    placed.isWaiting = isLoading
    if (!picture) return undefined
    const place = this.atlas.add(key, picture)
    if (!place) this.noteFull()
    return place
  }

  private noteFull(): void {
    if (performance.now() - this.atlasEmptied > EMPTY_ATLAS_EVERY_MS) this.isAtlasFull = true
  }

  private removeMesh(section: Section): void {
    const { mesh } = section
    if (!mesh) return
    section.mesh = undefined
    this.host.sceneOrigin.removeAndUntrack(mesh)
    mesh.geometry.dispose()
  }

  private makeMesh(section: Section): void {
    const shown = [...section.placed.values()].filter(({ quads }) => quads)
    const count = shown.reduce((sum, { quads }) => sum + quads!.count, 0)
    if (count === 0) {
      this.removeMesh(section)
      return
    }
    const positions = new Float32Array(count * 12)
    const uvs = new Float32Array(count * 8)
    const indices = new (count * 4 > 65_535 ? Uint32Array : Uint16Array)(count * 6)
    let quad = 0
    for (const { quads } of shown) {
      positions.set(quads!.positions, quad * 12)
      uvs.set(quads!.uvs, quad * 8)
      for (let i = 0; i < quads!.count; i++, quad++) {
        const first = quad * 4
        indices.set([first, first + 1, first + 2, first, first + 2, first + 3], quad * 6)
      }
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geometry.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(count * 16).fill(255), 4, true))
    geometry.setIndex(new THREE.BufferAttribute(indices, 1))

    if (section.mesh) {
      section.mesh.geometry.dispose()
      section.mesh.geometry = geometry
      this.writeColors(section)
      return
    }
    const mesh = new THREE.Mesh(geometry, this.material)
    mesh.renderOrder = 999
    // it never moves: the matrix is computed now and when the scene origin moves, not in every frame
    mesh.matrixAutoUpdate = false
    this.host.sceneOrigin.track(mesh, { updateMatrix: true })
    mesh.position.set(section.origin.x, section.origin.y, section.origin.z)
    section.mesh = mesh
    section.group.add(mesh)
    this.writeColors(section)
  }

  private writeColors({ mesh, placed }: Section): void {
    if (!mesh) return
    const attribute = mesh.geometry.getAttribute('color') as THREE.BufferAttribute
    const colors = attribute.array
    let at = 0
    for (const { quads, meta } of placed.values()) {
      if (!quads) continue
      const light = this.lights.brightnessOf(meta.blockLightNorm, meta.skyLightNorm)
      for (let quad = 0; quad < quads.count; quad++) {
        const brightness = (quads.glows[quad] ? 1 : light) * 255
        for (let corner = 0; corner < 4; corner++, at += 4) {
          for (let channel = 0; channel < 3; channel++) colors[at + channel] = quads.colors[quad * 3 + channel]! * brightness
        }
      }
    }
    attribute.needsUpdate = true
  }
}
