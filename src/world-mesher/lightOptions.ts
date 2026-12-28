import { loadLightTables, RUNTIME_LIGHT_TABLES_MIN_VERSION, supportsRuntimeLightTables } from '../lighting/tables/lightTablesRuntime'
import { versionToNumber } from '../lib/utils'
import type { WorldRendererConfig } from '../graphicsBackend/config'
import type { WorldLightOptions } from './messages'

type LightConfig = Pick<WorldRendererConfig, 'enableLighting' | 'enableClientLight' | 'trustColumnLight' | 'isPlayground'>

/** Why no light is calculated here although it is turned on, for F3. */
export const calculatedLightBlockReason = (version: string, config: LightConfig): string | null =>
  config.enableLighting && config.enableClientLight && !supportsRuntimeLightTables(version) ? `needs Minecraft ${RUNTIME_LIGHT_TABLES_MIN_VERSION}+` : null

export const worldLightOptions = (version: string, config: LightConfig, hasSkyLight: boolean): WorldLightOptions => {
  const options: WorldLightOptions = {
    hasSkyLight,
    // without tables the server's light is all there is
    useServerLight: true,
    // nobody sends any in the playground
    lightHasOwnPackets: !config.isPlayground && versionToNumber(version) >= versionToNumber('1.14') && versionToNumber(version) < versionToNumber('1.18')
  }
  if (config.enableLighting && config.enableClientLight && supportsRuntimeLightTables(version)) {
    const { emission, opacity, faces } = loadLightTables(version)
    options.tables = { emission, opacity, faces }
    options.useServerLight = config.trustColumnLight
  }
  return options
}
