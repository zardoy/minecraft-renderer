import type { WorldRendererThree } from './worldRendererThree'
import type { SkyMaterials } from './modules/skyMaterials'

/** What the modules that run on both renderers read from the world renderer. */
export type ModuleHost = Pick<
  WorldRendererThree,
  | 'scene'
  | 'sceneOrigin'
  | 'camera'
  | 'cameraShake'
  | 'getCameraPosition'
  | 'material'
  | 'itemsTexture'
  | 'resourcesManager'
  | 'playerStateReactive'
  | 'playerStateUtils'
  | 'reactiveState'
  | 'displayOptions'
  | 'worldRendererConfig'
  | 'onReactiveConfigUpdated'
  | 'timeOfTheDay'
  | 'viewDistance'
> & {
  /** Stars and clouds have their own shaders; without this they use the WebGL ones. */
  skyMaterials?: SkyMaterials
  /** How much farther away and larger than in vanilla sun and moon are: looks the same, but terrain behind 100 blocks hides them too. */
  skyBodyScale?: number
}

/**
 * Instance interface for module controllers
 */
export interface RendererModuleController {
  enable(): void
  disable(): void
  dispose(): void

  enablementCheck?: () => boolean
  autoEnableCheck?: () => boolean // Called when config updates, returns true to enable, false to disable
  render?: (deltaTime: number) => void
  updateTimeOfDay?: (time: number) => void
  updateMoonPhase?: (phase: number) => void
}

/**
 * Constructor type for module controllers. `Host` is `ModuleHost` for modules that run on both renderers, `WorldRendererThree` for
 * those that only work on WebGL.
 */
export type RendererModuleControllerConstructor<Host = WorldRendererThree> = new (worldRenderer: Host) => RendererModuleController

export interface RendererModuleManifest<Host = WorldRendererThree> {
  id: string

  controller: RendererModuleControllerConstructor<Host>

  enabledDefault?: boolean
  cannotBeDisabled?: boolean
  slowSystemAutoDisable?: boolean
  userSettingsSchema?: Record<string, any>

  requiresHeightmap?: boolean
}

export interface RegisteredModule {
  manifest: RendererModuleManifest<any>
  controller: RendererModuleController
  enabled: boolean
}

/** The optional parts of a world renderer (sky bodies, clouds, rain, particles...): which are on, and their per-frame callbacks. */
export class RendererModules<Host extends { worldRendererConfig: { moduleStates: Record<string, any> } }> {
  private modules: Record<string, RegisteredModule> = {}

  constructor(
    private readonly host: Host,
    private readonly onRender: Array<(deltaTime: number) => void>,
    manifests: Array<RendererModuleManifest<Host>>
  ) {
    for (const manifest of manifests) this.register(manifest)
  }

  register(manifest: RendererModuleManifest<Host>): void {
    if (manifest.id in this.modules) {
      console.warn(`Module ${manifest.id} is already registered`)
      return
    }
    this.modules[manifest.id] = { manifest, controller: new manifest.controller(this.host), enabled: false }
    if (manifest.enabledDefault) this.toggle(manifest.id, true)
  }

  /** Toggle a module on/off, or force a specific state. Returns whether it is on now. */
  toggle(moduleId: string, forceState?: boolean): boolean {
    const module = this.modules[moduleId]
    if (!module) {
      console.warn(`Module ${moduleId} not found`)
      return false
    }

    const targetState = forceState ?? !module.enabled
    if (targetState === module.enabled) return module.enabled
    if (!targetState && module.manifest.cannotBeDisabled) {
      console.warn(`Module ${moduleId} cannot be disabled`)
      return true
    }

    module.enabled = targetState
    const { controller } = module
    if (targetState) {
      controller.enable()
      if (controller.render && !this.onRender.includes(controller.render)) this.onRender.push(controller.render)
    } else {
      controller.disable()
      const index = controller.render ? this.onRender.indexOf(controller.render) : -1
      if (index !== -1) this.onRender.splice(index, 1)
    }
    return targetState
  }

  get<T = any>(moduleId: string): T | undefined {
    return this.modules[moduleId]?.controller as T | undefined
  }

  /** The state forced in the config wins, then the module's own check, then its default. */
  updateFromConfig(): void {
    const { moduleStates } = this.host.worldRendererConfig
    for (const [moduleId, { manifest, controller, enabled }] of Object.entries(this.modules)) {
      const forced = moduleStates[moduleId]
      const wanted = forced === 'enabled' ? true : forced === 'disabled' ? false : (controller.autoEnableCheck?.() ?? manifest.enabledDefault ?? false)
      if (wanted === enabled || (!wanted && manifest.cannotBeDisabled)) continue
      this.toggle(moduleId, wanted)
    }
  }

  updateTimeOfDay(time: number): void {
    for (const { controller } of Object.values(this.modules)) controller.updateTimeOfDay?.(time)
  }

  updateMoonPhase(phase: number): void {
    for (const { controller } of Object.values(this.modules)) controller.updateMoonPhase?.(phase)
  }

  get requiresHeightmap(): boolean {
    return Object.values(this.modules).some(m => m.enabled && m.manifest.requiresHeightmap)
  }

  dispose(): void {
    for (const { controller } of Object.values(this.modules)) {
      controller.dispose()
      const index = controller.render ? this.onRender.indexOf(controller.render) : -1
      if (index !== -1) this.onRender.splice(index, 1)
    }
    this.modules = {}
  }
}
