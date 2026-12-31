import type { RendererModuleManifest } from '../../three/rendererModuleSystem'
import { SHARED_MODULES } from '../../three/modules/index'
import { sunShadowsManifest } from './sunShadows'
import { wavingGrassManifest } from './wavingGrass'

/** The last two change the WebGL block shaders. */
export const BUILTIN_MODULES: RendererModuleManifest[] = [...SHARED_MODULES, wavingGrassManifest, sunShadowsManifest]
