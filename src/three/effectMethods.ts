import type { BlockBreakParticlesModule } from './modules/blockBreakParticles'

type EffectsHost = {
  setRain(enabled: boolean): void
  getModule<T>(moduleId: string): T | undefined
}

/** Backend methods for weather and particles, the same on WebGL and WebGPU. */
export const getEffectMethods = (worldRenderer: EffectsHost) => {
  const particles = () => worldRenderer.getModule<BlockBreakParticlesModule>('blockBreakParticles')
  return {
    setRain: (enabled: boolean) => worldRenderer.setRain(enabled),
    spawnBlockBreakParticles(x: number, y: number, z: number, blockName: string, floorMap: number[], biomeName?: string) {
      particles()?.spawnBlockBreakParticles(x, y, z, blockName, floorMap, biomeName)
    },
    spawnItemParticles(x: number, y: number, z: number, itemName: string, particleCount: number, floorMap?: number[]) {
      particles()?.spawnItemParticles(x, y, z, itemName, particleCount, floorMap)
    },
    spawnBlockCrackParticle(x: number, y: number, z: number, face: number, blockName: string, floorMap: number[], biomeName?: string) {
      particles()?.spawnCrackParticle(x, y, z, face, blockName, floorMap, biomeName)
    }
  }
}
