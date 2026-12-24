import * as THREE from 'three'
import type { ModuleHost, RendererModuleController, RendererModuleManifest } from '../rendererModuleSystem'
import { ParticleQuads } from './particleQuads'

// --- Tint data (lazy-loaded from globalThis.loadedData.tints at runtime) ---
const tints: Record<string, Record<string, [number, number, number]>> = {}
let tintsInitialized = false

function ensureTintsLoaded(): void {
  if (tintsInitialized) return
  const tintsData = (globalThis as any).loadedData?.tints
  if (!tintsData) return
  for (const key of Object.keys(tintsData)) {
    tints[key] = prepareTints(tintsData[key])
  }
  tintsInitialized = true
}

function prepareTints(data: any): Record<string, [number, number, number]> {
  const result: Record<string, [number, number, number]> = {}
  const defaultColor = tintToGl(data.default ?? 0xffffff)
  if (data.data) {
    for (const entry of data.data) {
      const color = tintToGl(entry.color)
      for (const key of entry.keys) {
        result[key] = color
      }
    }
  }
  return new Proxy(result, {
    get(target, prop: string) {
      return target[prop] ?? defaultColor
    }
  })
}

function tintToGl(tint: number): [number, number, number] {
  return [((tint >> 16) & 0xff) / 255, ((tint >> 8) & 0xff) / 255, (tint & 0xff) / 255]
}

function resolveTintColor(blockName: string, biomeName: string): [number, number, number] {
  ensureTintsLoaded()
  if (blockName === 'grass_block') return [1, 1, 1]
  if (blockName === 'redstone_wire') return [1, 1, 1]
  if (blockName === 'birch_leaves' || blockName === 'spruce_leaves' || blockName === 'lily_pad') {
    return tints.constant?.[blockName] ?? [1, 1, 1]
  }
  if (blockName.includes('leaves') || blockName === 'vine') {
    return tints.foliage?.[biomeName] ?? [1, 1, 1]
  }
  const grassTintedBlocks = ['short_grass', 'tall_grass', 'fern', 'large_fern', 'sugar_cane', 'grass']
  if (grassTintedBlocks.includes(blockName)) {
    return tints.grass?.[biomeName] ?? [1, 1, 1]
  }
  return [1, 1, 1]
}

interface BreakParticle {
  quads: ParticleQuads | undefined
  size: number
  u: number
  v: number
  su: number
  sv: number
  color: [number, number, number]
  active: boolean
  x: number
  y: number
  z: number
  prevX: number
  prevY: number
  prevZ: number
  xd: number
  yd: number
  zd: number
  age: number
  maxAge: number
  onGround: boolean
  floorMap: number[]
  blockX: number
  blockZ: number
}

const MAX_PARTICLES = 512
const TICK_RATE = 1 / 20

// LivingEntity.spawnItemParticles uses entity-local +Z forward. Three.js cameras look down -Z.
const _itemParticleOffset = new THREE.Vector3()
const _itemParticleVel = new THREE.Vector3()
const _itemParticleQuat = new THREE.Quaternion()

function vanillaItemParticleMotion(camQuat: THREE.Quaternion): { px: number; py: number; pz: number; xd: number; yd: number; zd: number } {
  const localX = (Math.random() - 0.5) * 0.3
  const localY = -Math.random() * 0.6 - 0.3
  _itemParticleOffset.set(localX, localY, -0.6).applyQuaternion(camQuat)
  _itemParticleVel.set((Math.random() - 0.5) * 0.1, Math.random() * 0.1 + 0.1, 0).applyQuaternion(camQuat)
  return {
    px: _itemParticleOffset.x,
    py: _itemParticleOffset.y,
    pz: _itemParticleOffset.z,
    xd: _itemParticleVel.x,
    yd: _itemParticleVel.y + 0.05,
    zd: _itemParticleVel.z
  }
}

export class BlockBreakParticlesModule implements RendererModuleController {
  private particles: BreakParticle[] = []
  /** One draw call per atlas. */
  private blockQuads?: ParticleQuads
  private itemQuads?: ParticleQuads
  private enabled = false
  private tickAccumulator = 0
  private nextParticleIndex = 0

  constructor(private readonly worldRenderer: ModuleHost) {}

  enable(): void {
    if (this.enabled) return
    this.enabled = true
  }

  disable(): void {
    if (!this.enabled) return
    this.enabled = false
  }

  dispose(): void {
    for (const quads of [this.blockQuads, this.itemQuads]) {
      if (!quads) continue
      this.worldRenderer.sceneOrigin.removeAndUntrack(quads.mesh)
      quads.mesh.material.dispose()
      quads.dispose()
    }
    this.blockQuads = undefined
    this.itemQuads = undefined
    this.particles = []
    this.nextParticleIndex = 0
  }

  render = (deltaTime: number): void => {
    if (!this.enabled) return

    this.tickAccumulator += deltaTime
    while (this.tickAccumulator >= TICK_RATE) {
      this.tickAccumulator -= TICK_RATE
      this.tickPhysics()
    }

    const alpha = this.tickAccumulator / TICK_RATE
    this.updateVisuals(alpha)
  }

  spawnBlockBreakParticles(worldX: number, worldY: number, worldZ: number, blockName: string, floorMap: number[], biomeName = 'plains'): void {
    if (!this.enabled) return

    const texInfo = this.resolveBlockTexture(blockName)
    if (!texInfo) return

    const tintColor = resolveTintColor(blockName, biomeName)

    for (let ox = 0; ox < 4; ox++) {
      for (let oy = 0; oy < 4; oy++) {
        for (let oz = 0; oz < 4; oz++) {
          const px = worldX + (ox + 0.5) / 4
          const py = worldY + (oy + 0.5) / 4
          const pz = worldZ + (oz + 0.5) / 4

          let motionX = px - worldX - 0.5
          let motionY = py - worldY - 0.5
          let motionZ = pz - worldZ - 0.5

          motionX += (Math.random() * 2 - 1) * 0.4
          motionY += (Math.random() * 2 - 1) * 0.4
          motionZ += (Math.random() * 2 - 1) * 0.4

          const strength = (Math.random() + Math.random() + 1) * 0.15
          const len = Math.sqrt(motionX * motionX + motionY * motionY + motionZ * motionZ)
          const xd = (motionX / len) * strength * 0.4
          const yd = (motionY / len) * strength * 0.4 + 0.1
          const zd = (motionZ / len) * strength * 0.4

          const maxAge = Math.floor(4 / (Math.random() * 0.9 + 0.1))

          this.createParticle(px, py, pz, xd, yd, zd, maxAge, texInfo, floorMap, worldX, worldZ, 1.0, tintColor)
        }
      }
    }
  }
  /**
   * Reuse the existing block-particle pool and physics for vanilla item-use
   * effects, but sample the item atlas and assign its material per particle.
   * Item atlas keys are currently the bare item name (for example "bread");
   * namespaced/prefixed fallbacks are retained for resource-pack variants.
   * Spawn pose matches LivingEntity.spawnItemParticles: 0.6 blocks along look,
   * with a downward local offset toward the held item.
   */
  spawnItemParticles(worldX: number, worldY: number, worldZ: number, itemName: string, particleCount: number, floorMap?: number[]): void {
    if (!this.enabled || particleCount <= 0) return
    const quads = this.getItemQuads()
    if (!quads) return

    const texInfo = this.resolveItemTexture(itemName)
    if (!texInfo) return

    const particleFloorMap = floorMap ?? new Array<number>(25).fill(Math.floor(worldY) - 20)
    this.worldRenderer.camera.updateMatrixWorld()
    const camQuat = this.worldRenderer.camera.getWorldQuaternion(_itemParticleQuat)
    for (let i = 0; i < particleCount; i++) {
      const motion = vanillaItemParticleMotion(camQuat)
      const maxAge = Math.floor(4 / (Math.random() * 0.9 + 0.1))
      this.createParticle(
        worldX + motion.px,
        worldY + motion.py,
        worldZ + motion.pz,
        motion.xd,
        motion.yd,
        motion.zd,
        maxAge,
        texInfo,
        particleFloorMap,
        worldX,
        worldZ,
        0.6,
        [1, 1, 1],
        quads
      )
    }
  }

  private tickPhysics(): void {
    for (const p of this.particles) {
      if (!p.active) continue

      p.prevX = p.x
      p.prevY = p.y
      p.prevZ = p.z

      p.age++
      if (p.age >= p.maxAge) {
        this.deactivateParticle(p)
        continue
      }

      p.yd -= 0.04
      p.x += p.xd
      p.y += p.yd
      p.z += p.zd

      // Recalculate onGround each tick (particle may move to a different column)
      const floorY = this.getFloorY(p)
      if (p.y <= floorY) {
        p.y = floorY
        p.yd = 0
        p.onGround = true
      } else {
        p.onGround = false
      }

      p.xd *= 0.98
      p.yd *= 0.98
      p.zd *= 0.98

      if (p.onGround) {
        p.xd *= 0.7
        p.zd *= 0.7
      }
    }
  }

  private updateVisuals(alpha: number): void {
    const batches = [this.getBlockQuads(), this.getItemQuads()]
    const eye = this.worldRenderer.getCameraPosition()
    const ax = Math.floor(eye.x)
    const ay = Math.floor(eye.y)
    const az = Math.floor(eye.z)
    for (const quads of batches) quads?.begin(eye.x - ax, eye.y - ay, eye.z - az)
    for (const p of this.particles) {
      if (!p.active) continue
      const x = p.prevX + (p.x - p.prevX) * alpha
      const y = p.prevY + (p.y - p.prevY) * alpha
      const z = p.prevZ + (p.z - p.prevZ) * alpha
      p.quads?.add(x - ax, y - ay, z - az, p.size, p.u, p.v, p.su, p.sv, p.color)
    }
    for (const quads of batches) {
      if (!quads) continue
      quads.end()
      // a tracked object takes world coordinates and follows the camera's origin until the next frame
      if (quads.mesh.visible) quads.mesh.position.set(ax, ay, az)
    }
  }

  spawnCrackParticle(worldX: number, worldY: number, worldZ: number, face: number, blockName: string, floorMap: number[], biomeName = 'plains'): void {
    if (!this.enabled) return

    const texInfo = this.resolveBlockTexture(blockName)
    if (!texInfo) return

    const tintColor = resolveTintColor(blockName, biomeName)

    // Random position within block, inset 0.1 on each axis
    let px = worldX + Math.random() * 0.8 + 0.1
    let py = worldY + Math.random() * 0.8 + 0.1
    let pz = worldZ + Math.random() * 0.8 + 0.1

    // Override position on the hit face axis to be at face + 0.1 offset outward
    switch (face) {
      case 0:
        py = worldY - 0.1
        break
      case 1:
        py = worldY + 1.0 + 0.1
        break
      case 2:
        pz = worldZ - 0.1
        break
      case 3:
        pz = worldZ + 1.0 + 0.1
        break
      case 4:
        px = worldX - 0.1
        break
      case 5:
        px = worldX + 1.0 + 0.1
        break
    }

    // Small random velocity, heavily damped
    const xd = (Math.random() * 2 - 1) * 0.4 * 0.2
    const yd = (Math.random() * 2 - 1) * 0.4 * 0.2 + 0.1 * 0.2
    const zd = (Math.random() * 2 - 1) * 0.4 * 0.2

    const maxAge = Math.floor(4 / (Math.random() * 0.9 + 0.1))

    this.createParticle(px, py, pz, xd, yd, zd, maxAge, texInfo, floorMap, worldX, worldZ, 0.6, tintColor)
  }

  private createParticle(
    px: number,
    py: number,
    pz: number,
    xd: number,
    yd: number,
    zd: number,
    maxAge: number,
    texInfo: { u: number; v: number; su: number; sv: number },
    floorMap: number[],
    blockX: number,
    blockZ: number,
    scaleFactor = 1.0,
    tintColor: [number, number, number] = [1, 1, 1],
    quads = this.getBlockQuads()
  ): void {
    if (!quads) return
    let particle = this.findInactiveParticle()

    if (!particle) {
      if (this.particles.length < MAX_PARTICLES) {
        particle = this.allocateParticle()
      } else {
        particle = this.recycleOldest()
      }
    }
    particle.quads = quads

    const randomU = Math.floor(Math.random() * 4)
    const randomV = Math.floor(Math.random() * 4)
    particle.u = texInfo.u + (randomU / 4) * texInfo.su
    particle.v = texInfo.v + (randomV / 4) * texInfo.sv
    particle.su = texInfo.su / 4
    particle.sv = texInfo.sv / 4
    // Apply tint: base darkening 0.6 × tint color
    particle.color = [0.6 * tintColor[0], 0.6 * tintColor[1], 0.6 * tintColor[2]]
    particle.size = 0.1 * (0.5 + Math.random() * 0.5) * 2 * scaleFactor

    particle.active = true
    particle.x = px
    particle.y = py
    particle.z = pz
    particle.prevX = px
    particle.prevY = py
    particle.prevZ = pz
    particle.xd = xd
    particle.yd = yd
    particle.zd = zd
    particle.age = 0
    particle.maxAge = maxAge
    particle.onGround = false
    particle.floorMap = floorMap
    particle.blockX = Math.floor(blockX)
    particle.blockZ = Math.floor(blockZ)
  }

  private allocateParticle(): BreakParticle {
    const particle: BreakParticle = {
      quads: undefined,
      size: 0,
      u: 0,
      v: 0,
      su: 0,
      sv: 0,
      color: [1, 1, 1],
      active: false,
      x: 0,
      y: 0,
      z: 0,
      prevX: 0,
      prevY: 0,
      prevZ: 0,
      xd: 0,
      yd: 0,
      zd: 0,
      age: 0,
      maxAge: 0,
      onGround: false,
      floorMap: [],
      blockX: 0,
      blockZ: 0
    }

    this.particles.push(particle)
    return particle
  }

  private findInactiveParticle(): BreakParticle | undefined {
    for (let i = 0; i < this.particles.length; i++) {
      const idx = (this.nextParticleIndex + i) % this.particles.length
      if (!this.particles[idx].active) {
        this.nextParticleIndex = (idx + 1) % this.particles.length
        return this.particles[idx]
      }
    }
    return undefined
  }

  private recycleOldest(): BreakParticle {
    let oldest: BreakParticle = this.particles[0]
    for (const p of this.particles) {
      if (p.age > oldest.age) {
        oldest = p
      }
    }
    this.deactivateParticle(oldest)
    return oldest
  }

  private deactivateParticle(p: BreakParticle): void {
    p.active = false
  }

  private getFloorY(particle: BreakParticle): number {
    let dx = Math.floor(particle.x) - particle.blockX
    let dz = Math.floor(particle.z) - particle.blockZ
    dx = Math.max(-2, Math.min(2, dx))
    dz = Math.max(-2, Math.min(2, dz))
    return particle.floorMap[(dz + 2) * 5 + (dx + 2)]
  }

  private resolveBlockTexture(blockName: string): { u: number; v: number; su: number; sv: number } | null {
    const resources = this.worldRenderer.resourcesManager.currentResources
    if (!resources) return null

    const atlasJson = resources.blocksAtlasJson
    const textures = atlasJson.textures

    if (textures[blockName]) return this.extractUV(textures[blockName], atlasJson)

    for (const suffix of ['_side', '_top', '_front', '_0', '']) {
      const key = blockName + suffix
      if (textures[key]) return this.extractUV(textures[key], atlasJson)
    }

    for (const key of Object.keys(textures)) {
      if (key.startsWith(blockName)) return this.extractUV(textures[key], atlasJson)
    }

    return null
  }
  private resolveItemTexture(itemName: string): { u: number; v: number; su: number; sv: number } | null {
    const resources = this.worldRenderer.resourcesManager.currentResources
    const atlasJson = resources?.itemsAtlasJson
    if (!atlasJson) return null

    const normalizedName = itemName.replace(/^minecraft:/, '')
    const textures = atlasJson.textures
    // Vanilla's item atlas uses bare names. Prefix/version fallbacks cover
    // known resource-pack layouts; model indirection is outside this API.
    const candidateKeys = [normalizedName, `item/${normalizedName}`, `items/${normalizedName}`]
    for (const key of candidateKeys) {
      if (textures[key]) return this.extractUV(textures[key], atlasJson)
    }
    for (const key of Object.keys(textures)) {
      if (key.endsWith(`/${normalizedName}`)) return this.extractUV(textures[key], atlasJson)
    }
    return null
  }

  private extractUV(
    texInfo: { u: number; v: number; su?: number; sv?: number },
    atlasJson: { suSv: number }
  ): { u: number; v: number; su: number; sv: number } {
    return {
      u: texInfo.u,
      v: texInfo.v,
      su: texInfo.su ?? atlasJson.suSv,
      sv: texInfo.sv ?? atlasJson.suSv
    }
  }

  private getBlockQuads(): ParticleQuads | undefined {
    this.blockQuads = this.syncQuads(this.blockQuads, this.worldRenderer.material.map)
    return this.blockQuads
  }

  private getItemQuads(): ParticleQuads | undefined {
    this.itemQuads = this.syncQuads(this.itemQuads, this.worldRenderer.itemsTexture)
    return this.itemQuads
  }

  /** The atlas is replaced when a resource pack is switched. */
  private syncQuads(quads: ParticleQuads | undefined, atlas: THREE.Texture | null): ParticleQuads | undefined {
    if (!atlas) return undefined
    if (!quads) {
      const material = new THREE.MeshBasicMaterial({ map: atlas, vertexColors: true, transparent: true, alphaTest: 0.1 })
      quads = new ParticleQuads(material, MAX_PARTICLES)
      this.worldRenderer.sceneOrigin.addAndTrack(quads.mesh)
    }
    const material = quads.mesh.material as THREE.MeshBasicMaterial
    if (material.map !== atlas) {
      material.map = atlas
      material.needsUpdate = true
    }
    return quads
  }
}

export const blockBreakParticlesManifest: RendererModuleManifest<ModuleHost> = {
  id: 'blockBreakParticles',
  controller: BlockBreakParticlesModule,
  enabledDefault: true,
  cannotBeDisabled: true,
  requiresHeightmap: false
}
