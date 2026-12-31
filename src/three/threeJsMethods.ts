import { AppViewer } from '../graphicsBackend'
import type { ThreeJsBackendMethods } from '../webgl/graphicsBackendBase'

/** The WebGPU backend has the same methods; the ones it does not support yet do nothing. */
const hasRendererMethods = (backend: { id: string } | undefined): boolean => ['threejs', 'webgpu', 'webgpu-off-thread'].includes(backend?.id ?? '')

/** @deprecated Use getDecoratedThreeJsRendererMethods instead */
export function getThreeJsRendererMethods(): ThreeJsBackendMethods | undefined {
  const renderer = globalThis.appViewer.backend
  if (!renderer?.backendMethods || !hasRendererMethods(renderer)) return
  return new Proxy(renderer.backendMethods, {
    get(target, prop) {
      return async (...args) => {
        const result = await (target[prop as any] as any)(...args)
        return result
      }
    }
  }) as ThreeJsBackendMethods
}

export function getDecoratedThreeJsRendererMethods(appViewer: AppViewer): ThreeJsBackendMethods | undefined {
  return () => {
    const renderer = appViewer.backend
    if (!renderer?.backendMethods || !hasRendererMethods(renderer)) return
    return new Proxy(renderer.backendMethods, {
      get(target, prop) {
        return async (...args) => {
          const result = await (target[prop as any] as any)(...args)
          return result
        }
      }
    }) as ThreeJsBackendMethods
  }
}
