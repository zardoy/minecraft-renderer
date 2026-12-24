import * as THREE from 'three'
import type { ModuleHost, RendererModuleController, RendererModuleManifest } from '../rendererModuleSystem'
import { skyMaterialsWebGL, type Stars } from './skyMaterials'

export class StarfieldModule implements RendererModuleController {
  private stars?: Stars
  private timer = new THREE.Timer()
  private enabled = false
  private currentTime?: number

  constructor(private readonly worldRenderer: ModuleHost) {}

  enable(): void {
    if (this.enabled) return
    this.enabled = true
    this.updateVisibility()
  }

  disable(): void {
    if (!this.enabled) return
    this.enabled = false
    this.removeStars()
  }

  toggle(): boolean {
    if (this.enabled) {
      this.disable()
    } else {
      this.enable()
    }
    return this.enabled
  }

  enablementCheck?: () => boolean = () => {
    if (!this.currentTime) return false
    const nightTime = 13_500
    const morningStart = 23_000
    return this.currentTime > nightTime && this.currentTime < morningStart
  }

  render?: (deltaTime: number) => void = () => {
    if (!this.stars) return
    this.timer.update(performance.now())
    this.stars.setTime(this.timer.getElapsed() * 0.2)
  }

  /**
   * Update visibility based on time of day (0-24000 Minecraft ticks).
   */
  updateTimeOfDay(time: number): void {
    this.currentTime = time
    if (this.enabled) {
      this.updateVisibility()
    }
  }

  private updateVisibility(): void {
    if (!this.enabled) return
    const shouldShow = this.enablementCheck?.() ?? false
    if (shouldShow && !this.stars) {
      this.createStars()
    } else if (!shouldShow && this.stars) {
      this.removeStars()
    }
  }

  private createStars(): void {
    if (this.stars) return

    const radius = 80
    const depth = 50
    const count = 7000
    const factor = 7
    const saturation = 10

    const genStar = (r: number): THREE.Vector3 =>
      new THREE.Vector3().setFromSpherical(new THREE.Spherical(r, Math.acos(1 - Math.random() * 2), Math.random() * 2 * Math.PI))

    const positions: number[] = []
    const colors: number[] = []
    const sizes = Array.from({ length: count }, () => (0.5 + 0.5 * Math.random()) * factor)
    const color = new THREE.Color()
    let r = radius + depth
    const increment = depth / count

    for (let i = 0; i < count; i++) {
      r -= increment * Math.random()
      positions.push(...genStar(r).toArray())
      color.setHSL(i / count, saturation, 0.9)
      colors.push(color.r, color.g, color.b)
    }

    // The stars are depth tested (opaque blocks hide them) but do not write depth, so whatever transparent is drawn later
    // (clouds, leaves, particles) is not cut by them.
    this.stars = (this.worldRenderer.skyMaterials ?? skyMaterialsWebGL).createStars({
      positions: new Float32Array(positions),
      colors: new Float32Array(colors),
      sizes: new Float32Array(sizes)
    })
    // renderOrder=-1 keeps stars at the FRONT of the transparent queue, so any
    // transparent foreground (leaves, glass, water) still composites on top of them.
    this.stars.object.renderOrder = -1
    this.worldRenderer.scene.add(this.stars.object)
  }

  dispose(): void {
    this.removeStars()
  }

  private removeStars(): void {
    if (!this.stars) return
    this.worldRenderer.scene.remove(this.stars.object)
    this.stars.dispose()
    this.stars = undefined
  }
}

export const starfieldManifest: RendererModuleManifest<ModuleHost> = {
  id: 'starfield',
  controller: StarfieldModule,
  enabledDefault: true,
  cannotBeDisabled: true
}
