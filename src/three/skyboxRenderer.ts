import * as THREE from 'three'
import { DebugGui } from '../lib/DebugGui'
import { loadThreeJsTextureFromUrlSync } from './threeJsUtils'
import { AIR_FOG_NEAR, WATER_FOG_NEAR } from './fogDistance'
import { DEFAULT_WATER_FOG_COLOR, getWaterFogEnd, waterFogColorToRgb } from './waterFog'

export const DEFAULT_TEMPERATURE = 0.75

/**
 * The planes ignore depth, so they paint over every solid object drawn before them. three orders those by material id,
 * i.e. by who was created first: without an order of their own they covered the block outline.
 */
export const SKY_PLANE_RENDER_ORDER = -100

/** Average of the middle rows of an equirectangular image, which are the ones at eye level. */
function averageHorizonColor(image: OffscreenCanvas): THREE.Color {
  const pixel = new OffscreenCanvas(1, 1).getContext('2d')!
  pixel.imageSmoothingQuality = 'high'
  pixel.drawImage(image, 0, image.height * 0.45, image.width, image.height * 0.1, 0, 0, 1, 1)
  const [r = 0, g = 0, b = 0] = pixel.getImageData(0, 0, 1, 1).data
  return new THREE.Color(r / 255, g / 255, b / 255)
}

export class SkyboxRenderer {
  private texture: THREE.Texture | null = null
  private mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial> | null = null
  private skyMesh: THREE.Mesh | null = null
  private voidMesh: THREE.Mesh | null = null

  // World state
  private worldTime = 0
  private partialTicks = 0
  private viewDistance = 4
  /** Land is drawn up to this many blocks, beyond the view distance too (`FarLandLayer`, 0 = no such land): fog and sky reach as far. */
  landDistance = 0
  private temperature = DEFAULT_TEMPERATURE
  private inWater = false
  private waterBreathing = false
  private underwaterSeconds = 0
  private readonly waterFogColor = DEFAULT_WATER_FOG_COLOR
  private fogBrightness = 0
  private prevFogBrightness = 0
  private readonly fogOrangeness = 0 // Debug property to control sky color orangeness
  private readonly distanceFactor = 2.7
  /**
   * One fog and one background colour, changed in place. A new THREE.Fog every frame made three.js look up the program of every
   * material with fog (all chunk materials, entities) on every frame: it compares the fog by identity. ~20 % of the main thread on a
   * Mali-G57 phone.
   */
  private readonly fog = new THREE.Fog(0x00_00_00, 0, 1)
  private readonly backgroundColor = new THREE.Color()
  private readonly tempColor = new THREE.Color()
  /** Of the skybox image where the terrain ends: the fog fades into it. */
  private readonly imageHorizonColor = new THREE.Color()

  private readonly brightnessAtPosition = 1
  debugGui: DebugGui

  constructor(
    private readonly scene: THREE.Scene,
    public defaultSkybox: boolean,
    public initialImage: string | null
  ) {
    this.debugGui = new DebugGui(
      'skybox_renderer',
      this,
      ['temperature', 'worldTime', 'inWater', 'waterBreathing', 'fogOrangeness', 'brightnessAtPosition', 'distanceFactor'],
      {
        brightnessAtPosition: { min: 0, max: 1, step: 0.01 },
        temperature: { min: 0, max: 1, step: 0.01 },
        worldTime: { min: 0, max: 24_000, step: 1 },
        fogOrangeness: { min: -1, max: 1, step: 0.01 },
        distanceFactor: { min: 0, max: 5, step: 0.01 }
      }
    )

    this.createGradientSky()
    // this.debugGui.activate()
  }

  async init() {
    if (this.initialImage) {
      await this.setSkyboxImage(this.initialImage)
    }
  }

  async setSkyboxImage(imageUrl: string) {
    // not TextureLoader: it needs `document`, which the render workers do not have
    const { texture, promise } = loadThreeJsTextureFromUrlSync(imageUrl)
    await promise
    texture.mapping = THREE.EquirectangularReflectionMapping
    // Keep pixelated look
    texture.minFilter = THREE.NearestFilter
    texture.magFilter = THREE.NearestFilter
    texture.needsUpdate = true
    this.texture?.dispose()
    this.texture = texture
    this.imageHorizonColor.copy(averageHorizonColor(texture.image as OffscreenCanvas))

    // Create or update the skybox
    if (this.mesh) {
      // Just update the texture on the existing material
      this.mesh.material.map = this.texture
      this.mesh.material.needsUpdate = true
    } else {
      // Create a large sphere geometry for the skybox
      const geometry = new THREE.SphereGeometry(500, 60, 40)
      // Flip the geometry inside out
      geometry.scale(-1, 1, 1)

      // Create material using the loaded texture
      const material = new THREE.MeshBasicMaterial({
        map: this.texture,
        side: THREE.FrontSide, // Changed to FrontSide since we're flipping the geometry
        fog: false, // the image is the sky: it is farther than any fog reaches and would only show the fog's colour
        depthTest: false,
        depthWrite: false
      })

      // Create and add the skybox mesh
      this.mesh = new THREE.Mesh(geometry, material)
      this.mesh.renderOrder = SKY_PLANE_RENDER_ORDER
      this.scene.add(this.mesh)
    }
    this.updateSkyColors()
  }

  update(cameraPosition: THREE.Vector3, newViewDistance: number, deltaSeconds = 0) {
    if (this.inWater) this.underwaterSeconds += deltaSeconds
    if (newViewDistance !== this.viewDistance) {
      this.viewDistance = newViewDistance
    }
    this.updateSkyColors()
  }

  // Update world time
  updateTime(timeOfDay: number, partialTicks = 0) {
    if (this.debugGui.visible) return
    this.worldTime = timeOfDay
    this.partialTicks = partialTicks
    this.updateSkyColors()
  }

  // Update view distance
  updateViewDistance(viewDistance: number) {
    this.viewDistance = viewDistance
    this.updateSkyColors()
  }

  // Update temperature (for biome support)
  updateTemperature(temperature: number) {
    if (this.debugGui.visible) return
    this.temperature = temperature
    this.updateSkyColors()
  }

  // Update water state
  updateWaterState(inWater: boolean, waterBreathing: boolean) {
    if (this.debugGui.visible) return
    // Vanilla restarts the vision ramp every time the camera leaves the water.
    if (!inWater) this.underwaterSeconds = 0
    this.inWater = inWater
    this.waterBreathing = waterBreathing
    this.updateSkyColors()
  }

  // Update default skybox setting
  updateDefaultSkybox(defaultSkybox: boolean) {
    if (this.debugGui.visible) return
    this.defaultSkybox = defaultSkybox
    this.updateSkyColors()
  }

  private createGradientSky() {
    const size = 64
    const scale = 256 / size + 2

    {
      const geometry = new THREE.PlaneGeometry(size * scale * 2, size * scale * 2)
      geometry.rotateX(-Math.PI / 2)
      geometry.translate(0, 16, 0)

      const material = new THREE.MeshBasicMaterial({
        color: 0xff_ff_ff,
        side: THREE.DoubleSide,
        depthTest: false,
        depthWrite: false // WebGL implies it, WebGPU would hide everything behind the plane
      })

      this.skyMesh = new THREE.Mesh(geometry, material)
      this.skyMesh.renderOrder = SKY_PLANE_RENDER_ORDER
      this.scene.add(this.skyMesh)
    }

    {
      const geometry = new THREE.PlaneGeometry(size * scale * 2, size * scale * 2)
      geometry.rotateX(-Math.PI / 2)
      geometry.translate(0, -16, 0)

      const material = new THREE.MeshBasicMaterial({
        color: 0xff_ff_ff,
        side: THREE.DoubleSide,
        depthTest: false,
        depthWrite: false // WebGL implies it, WebGPU would hide everything behind the plane
      })

      this.voidMesh = new THREE.Mesh(geometry, material)
      this.voidMesh.renderOrder = SKY_PLANE_RENDER_ORDER
      this.scene.add(this.voidMesh)
    }

    this.updateSkyColors()
  }

  private getFogColor(partialTicks = 0): THREE.Vector3 {
    const angle = this.getCelestialAngle(partialTicks)
    let rotation = Math.cos(angle * Math.PI * 2) * 2 + 0.5
    rotation = Math.max(0, Math.min(1, rotation))

    let x = 0.752_941_2
    let y = 0.847_058_83
    let z = 1

    x *= rotation * 0.94 + 0.06
    y *= rotation * 0.94 + 0.06
    z *= rotation * 0.91 + 0.09

    return new THREE.Vector3(x, y, z)
  }

  private getSkyColor(x = 0, z = 0, partialTicks = 0): THREE.Vector3 {
    const angle = this.getCelestialAngle(partialTicks)
    let brightness = Math.cos(angle * 3.141_593 * 2) * 2 + 0.5

    if (brightness < 0) brightness = 0
    if (brightness > 1) brightness = 1

    const temperature = this.getTemperature(x, z)
    const rgb = this.getSkyColorByTemp(temperature)

    const red = ((rgb >> 16) & 0xff) / 255
    const green = ((rgb >> 8) & 0xff) / 255
    const blue = (rgb & 0xff) / 255

    return new THREE.Vector3(red * brightness, green * brightness, blue * brightness)
  }

  private calculateCelestialAngle(time: number, partialTicks: number): number {
    const modTime = time % 24_000
    let angle = (modTime + partialTicks) / 24_000 - 0.25

    if (angle < 0) {
      angle++
    }
    if (angle > 1) {
      angle--
    }

    angle = 1 - (Math.cos(angle * Math.PI) + 1) / 2
    angle += (angle - angle) / 3

    return angle
  }

  private getCelestialAngle(partialTicks: number): number {
    return this.calculateCelestialAngle(this.worldTime, partialTicks)
  }

  private getTemperature(x: number, z: number): number {
    return this.temperature
  }

  private getSkyColorByTemp(temperature: number): number {
    temperature /= 3
    if (temperature < -1) temperature = -1
    if (temperature > 1) temperature = 1

    // Apply debug fog orangeness to hue - positive values make it more orange, negative make it less orange
    const baseHue = 0.622_222_2 - temperature * 0.05
    // Orange is around hue 0.08-0.15, so we need to shift from blue-purple (0.62) toward orange
    // Use a more dramatic shift and also increase saturation for more noticeable effect
    const orangeHue = 0.12 // Orange hue value
    const hue =
      this.fogOrangeness > 0
        ? baseHue + (orangeHue - baseHue) * this.fogOrangeness * 0.8 // Blend toward orange
        : baseHue + this.fogOrangeness * 0.1 // Subtle shift for negative values
    const saturation = 0.5 + temperature * 0.1 + Math.abs(this.fogOrangeness) * 0.3 // Increase saturation with orangeness
    const brightness = 1

    return this.hsbToRgb(hue, saturation, brightness)
  }

  private hsbToRgb(hue: number, saturation: number, brightness: number): number {
    let r = 0
    let g = 0
    let b = 0
    if (saturation === 0) {
      r = g = b = Math.floor(brightness * 255 + 0.5)
    } else {
      const h = (hue - Math.floor(hue)) * 6
      const f = h - Math.floor(h)
      const p = brightness * (1 - saturation)
      const q = brightness * (1 - saturation * f)
      const t = brightness * (1 - saturation * (1 - f))
      switch (Math.floor(h)) {
        case 0:
          r = Math.floor(brightness * 255 + 0.5)
          g = Math.floor(t * 255 + 0.5)
          b = Math.floor(p * 255 + 0.5)
          break
        case 1:
          r = Math.floor(q * 255 + 0.5)
          g = Math.floor(brightness * 255 + 0.5)
          b = Math.floor(p * 255 + 0.5)
          break
        case 2:
          r = Math.floor(p * 255 + 0.5)
          g = Math.floor(brightness * 255 + 0.5)
          b = Math.floor(t * 255 + 0.5)
          break
        case 3:
          r = Math.floor(p * 255 + 0.5)
          g = Math.floor(q * 255 + 0.5)
          b = Math.floor(brightness * 255 + 0.5)
          break
        case 4:
          r = Math.floor(t * 255 + 0.5)
          g = Math.floor(p * 255 + 0.5)
          b = Math.floor(brightness * 255 + 0.5)
          break
        case 5:
          r = Math.floor(brightness * 255 + 0.5)
          g = Math.floor(p * 255 + 0.5)
          b = Math.floor(q * 255 + 0.5)
          break
      }
    }
    return 0xff_00_00_00 | (r << 16) | (g << 8) | Math.trunc(b)
  }

  private updateSkyColors() {
    if (!this.skyMesh || !this.voidMesh) return

    // If default skybox is disabled, hide the skybox meshes
    if (!this.defaultSkybox) {
      this.skyMesh.visible = false
      this.voidMesh.visible = false
      if (this.mesh) {
        this.mesh.visible = false
      }
      return
    }

    // The image replaces the gradient; under water the planes take over, in the colour of the water fog
    const showImage = !!this.mesh && !this.inWater
    if (this.mesh) this.mesh.visible = showImage
    this.skyMesh.visible = !showImage
    this.voidMesh.visible = !showImage

    // Update fog brightness with smooth transition
    this.prevFogBrightness = this.fogBrightness
    const renderDistance = this.viewDistance / 32
    const targetBrightness = this.brightnessAtPosition * (1 - renderDistance) + renderDistance
    this.fogBrightness += (targetBrightness - this.fogBrightness) * 0.1

    // Handle water fog
    if (this.inWater) {
      const fogColor = this.tempColor.setRGB(...waterFogColorToRgb(this.waterFogColor))
      const fogEnd = Math.min(getWaterFogEnd(this.underwaterSeconds, this.waterBreathing), this.viewDistance * 16 * this.distanceFactor)
      this.applyFog(fogColor, WATER_FOG_NEAR, fogEnd)

      // Looking at the sky or void from below the surface shows the water fog colour.
      ;(this.skyMesh.material as THREE.MeshBasicMaterial).color.copy(fogColor)
      ;(this.voidMesh.material as THREE.MeshBasicMaterial).color.copy(fogColor)
      return
    }

    // Normal sky colors
    const viewDistance = this.viewDistance * 16
    const viewFactor = 1 - (0.25 + (0.75 * this.viewDistance) / 32) ** 0.25

    const angle = this.getCelestialAngle(this.partialTicks)
    const skyColor = this.getSkyColor(0, 0, this.partialTicks)
    const fogColor = this.getFogColor(this.partialTicks)

    const brightness = Math.cos(angle * Math.PI * 2) * 2 + 0.5
    const clampedBrightness = Math.max(0, Math.min(1, brightness))

    // Interpolate fog brightness
    const interpolatedBrightness = this.prevFogBrightness + (this.fogBrightness - this.prevFogBrightness) * this.partialTicks

    const red = (fogColor.x + (skyColor.x - fogColor.x) * viewFactor) * clampedBrightness * interpolatedBrightness
    const green = (fogColor.y + (skyColor.y - fogColor.y) * viewFactor) * clampedBrightness * interpolatedBrightness
    const blue = (fogColor.z + (skyColor.z - fogColor.z) * viewFactor) * clampedBrightness * interpolatedBrightness

    if (showImage) this.tempColor.copy(this.imageHorizonColor)
    else this.tempColor.setRGB(red, green, blue)
    const fogEnd = viewDistance * this.distanceFactor
    const reach = Math.max(1, this.landDistance / fogEnd)
    this.applyFog(this.tempColor, AIR_FOG_NEAR, fogEnd * reach)
    // scaled around the camera like the fog: the sky looks the same
    this.skyMesh.scale.setScalar(reach)
    this.voidMesh.scale.setScalar(reach)
    ;(this.skyMesh.material as THREE.MeshBasicMaterial).color.setRGB(skyColor.x, skyColor.y, skyColor.z)
    ;(this.voidMesh.material as THREE.MeshBasicMaterial).color.setRGB(skyColor.x * 0.2 + 0.04, skyColor.y * 0.2 + 0.04, skyColor.z * 0.6 + 0.1)
  }

  private applyFog(color: THREE.Color, near: number, far: number) {
    this.fog.color.copy(color)
    this.fog.near = near
    this.fog.far = far
    this.backgroundColor.copy(color)
    if (this.scene.fog !== this.fog) this.scene.fog = this.fog
    if (this.scene.background !== this.backgroundColor) this.scene.background = this.backgroundColor
  }

  dispose() {
    if (this.texture) {
      this.texture.dispose()
    }
    if (this.mesh) {
      this.mesh.geometry.dispose()
      ;(this.mesh.material as THREE.Material).dispose()
      this.scene.remove(this.mesh)
    }
    if (this.skyMesh) {
      this.skyMesh.geometry.dispose()
      ;(this.skyMesh.material as THREE.Material).dispose()
      this.scene.remove(this.skyMesh)
    }
    if (this.voidMesh) {
      this.voidMesh.geometry.dispose()
      ;(this.voidMesh.material as THREE.Material).dispose()
      this.scene.remove(this.voidMesh)
    }
  }
}
