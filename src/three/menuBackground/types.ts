import type { ResourcesManager } from '../../resourcesManager/resourcesManager'
import type { V2CameraId, V2SceneId, MinecraftBlockGroupId, V2MenuBackgroundOptions } from './v2'
import { MENU_BACKGROUND_OPTION_DEFAULTS } from './config'

export type { V2CameraId, V2SceneId, MinecraftBlockGroupId } from './v2'

/** The tunnel styles need a WebGPU renderer, with WebGL V2 is shown instead. */
export type MenuBackgroundMode = 'classic' | 'v2' | 'worldBlocks' | 'tunnel' | 'tunnelCalm'

export interface MenuBackgroundOptions {
  /** Visual style. Defaults to {@link MENU_BACKGROUND_OPTION_DEFAULTS.mode}, or `worldBlocks` in single-file build. */
  mode?: MenuBackgroundMode
  /** V2 style: load block atlas and render textured cubes (requires assets / mcData). */
  useMinecraftTextures?: boolean
  v2Scene?: V2SceneId
  v2Camera?: V2CameraId
  /** Block pool when {@link useMinecraftTextures} is enabled. */
  v2BlockGroup?: MinecraftBlockGroupId
  /** Camera path speed (1 = 100%). */
  v2CameraSpeed?: number
  /** Block fly-through + sky drift speed (1 = 100%). */
  v2BlockSpeed?: number
  /** Tunnel styles: a still picture. `AppViewer` sets it from the system's setting (a render worker cannot read that). */
  reducedMotion?: boolean
  /**
   * Optional shared resource manager (e.g. appViewer.resourcesManager).
   * Caller should run `updateAssetsData` after mcData is loaded when using textured cubes.
   */
  resourcesManager?: ResourcesManager
}

export function resolveMenuBackgroundMode(options?: MenuBackgroundOptions, singleFileBuild = false): MenuBackgroundMode {
  if (options?.mode) return options.mode
  if (singleFileBuild) return 'worldBlocks'
  return MENU_BACKGROUND_OPTION_DEFAULTS.mode
}

export function v2OptionsFrom(options: MenuBackgroundOptions): V2MenuBackgroundOptions {
  return {
    useMinecraftTextures: options.useMinecraftTextures,
    initialScene: options.v2Scene,
    initialCamera: options.v2Camera,
    initialBlockGroup: options.v2BlockGroup,
    initialCameraSpeed: options.v2CameraSpeed,
    initialBlockSpeed: options.v2BlockSpeed,
    resourcesManager: options.resourcesManager
  }
}
