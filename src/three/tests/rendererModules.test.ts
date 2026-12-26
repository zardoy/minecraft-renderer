import { describe, expect, it } from 'vitest'
import { RendererModules, type RendererModuleManifest } from '../rendererModuleSystem'

type Host = { worldRendererConfig: { moduleStates: Record<string, any> } }

const setup = (manifest: Partial<RendererModuleManifest<Host>> = {}, auto?: () => boolean) => {
  const calls: string[] = []
  class Controller {
    autoEnableCheck = auto
    render = () => {}
    enable() {
      calls.push('enable')
    }
    disable() {
      calls.push('disable')
    }
    dispose() {
      calls.push('dispose')
    }
  }
  const host: Host = { worldRendererConfig: { moduleStates: {} } }
  const onRender: Array<(dt: number) => void> = []
  const modules = new RendererModules<Host>(host, onRender, [{ id: 'm', controller: Controller, ...manifest }])
  return { calls, host, onRender, modules }
}

describe('RendererModules', () => {
  it('registers the frame callback while a module is on, and drops it on disable and dispose', () => {
    const { modules, onRender } = setup({ enabledDefault: true })
    expect(onRender).toHaveLength(1)
    modules.toggle('m', false)
    expect(onRender).toHaveLength(0)
    modules.toggle('m', true)
    modules.toggle('m', true)
    expect(onRender).toHaveLength(1)
    modules.dispose()
    expect(onRender).toHaveLength(0)
  })

  it('the state forced in the config wins over the module check, which wins over the default', () => {
    let wanted = false
    const { modules, host, onRender } = setup({ enabledDefault: true }, () => wanted)
    modules.updateFromConfig()
    expect(onRender).toHaveLength(0)
    host.worldRendererConfig.moduleStates.m = 'enabled'
    modules.updateFromConfig()
    expect(onRender).toHaveLength(1)
    host.worldRendererConfig.moduleStates.m = 'disabled'
    wanted = true
    modules.updateFromConfig()
    expect(onRender).toHaveLength(0)
    host.worldRendererConfig.moduleStates.m = 'auto'
    modules.updateFromConfig()
    expect(onRender).toHaveLength(1)
  })

  it('keeps a module that cannot be disabled', () => {
    const { modules, host, calls } = setup({ enabledDefault: true, cannotBeDisabled: true })
    host.worldRendererConfig.moduleStates.m = 'disabled'
    modules.updateFromConfig()
    expect(calls).toEqual(['enable'])
  })
})
