import { describe, expect, it } from 'vitest'
import { formatLightingLine, lightingModeLabel, resolveLightingMode } from './lightingDebugInfo'

describe('lighting mode', () => {
  it('disabled wins, then the client engine, otherwise server light', () => {
    expect(resolveLightingMode(false, true)).toBe('disabled')
    expect(resolveLightingMode(true, true)).toBe('client')
    expect(resolveLightingMode(true, false)).toBe('server')
  })

  it('labels match the F3 wording of the original client light engine PR', () => {
    expect(lightingModeLabel({ mode: 'disabled', clientEngineUnavailableReason: null })).toBe('Lighting Disabled')
    expect(lightingModeLabel({ mode: 'client', clientEngineUnavailableReason: null })).toBe('Client Engine')
    expect(lightingModeLabel({ mode: 'server', clientEngineUnavailableReason: null })).toBe('Server Lighting')
  })

  it('says why the client engine is not running when it was requested', () => {
    expect(lightingModeLabel({ mode: 'server', clientEngineUnavailableReason: 'unsupported version 1.20.1' })).toBe(
      'Server Lighting, client engine off: unsupported version 1.20.1'
    )
  })
})

describe('formatLightingLine', () => {
  it('prints block light, sky light and the mode', () => {
    expect(formatLightingLine({ mode: 'client', block: 14, sky: 12, clientEngineUnavailableReason: null })).toBe('Light: 14 (12 sky) (Client Engine)')
  })

  it('says where the light of the chunks came from', () => {
    const info = { mode: 'client', block: 1, sky: 2, clientEngineUnavailableReason: null } as const
    expect(formatLightingLine({ ...info, chunks: { fromServer: 80, calculated: 1, waitedInVain: 0 } })).toBe(
      'Light: 1 (2 sky) (Client Engine: 80 from server, 1 calculated)'
    )
    expect(formatLightingLine({ ...info, chunks: { fromServer: 80, calculated: 1, waitedInVain: 3 } })).toContain('1 calculated, 3 waited in vain')
    expect(formatLightingLine({ ...info, mode: 'disabled', chunks: { fromServer: 0, calculated: 0, waitedInVain: 0 } })).toBe(
      'Light: 1 (2 sky) (Lighting Disabled)'
    )
  })

  it('shows ? while the section has no light data', () => {
    expect(formatLightingLine({ mode: 'server', block: undefined, sky: undefined, clientEngineUnavailableReason: null })).toBe(
      'Light: ? (? sky) (Server Lighting)'
    )
  })
})
