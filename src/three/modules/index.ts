import type { ModuleHost, RendererModuleManifest } from '../rendererModuleSystem'
import { blockBreakParticlesManifest } from './blockBreakParticles'
import { cameraBobbingManifest } from './cameraBobbing'
import { cloudsManifest } from './clouds'
import { rainManifest } from './rain'
import { starfieldManifest } from './starfield'
import { sunMoonManifest } from './sunMoon'

/** Run on both renderers, in this order. */
export const SHARED_MODULES: Array<RendererModuleManifest<ModuleHost>> = [
  starfieldManifest,
  sunMoonManifest,
  cloudsManifest,
  rainManifest,
  cameraBobbingManifest,
  blockBreakParticlesManifest
]
