/**
 * WebGPU capability probing.
 *
 * Kept dependency-free and side-effect-free so the playground / harness can call it
 * before deciding which backend to load (and so iOS crash-testing can report exactly
 * which limits the device reported).
 */

export type WebGpuLimitsReport = {
  maxStorageBufferBindingSize: number
  maxBufferSize: number
  maxComputeWorkgroupSizeX: number
  maxComputeInvocationsPerWorkgroup: number
  maxStorageBuffersPerShaderStage: number
}

export type WebGpuSupport =
  | { supported: false; reason: string }
  | {
      supported: true
      adapterInfo: { vendor: string; architecture: string; device: string; description: string }
      features: string[]
      limits: WebGpuLimitsReport
      /** True when the adapter reports itself as a fallback (software) adapter. */
      isFallbackAdapter: boolean
    }

/** Maximum faces addressable given a storage-buffer binding limit (16 B per face). */
export const BYTES_PER_FACE = 16

export function maxFacesForLimits(limits: WebGpuLimitsReport): number {
  return Math.floor(limits.maxStorageBufferBindingSize / BYTES_PER_FACE)
}

/** CPU rasterizers behind WebGPU: correct but far slower than WebGL on the same machine's GPU. */
const SOFTWARE_ADAPTER = /swiftshader|llvmpipe|lavapipe|softpipe|microsoft basic render/i

/**
 * Whether an adapter is a software (fallback) one. Current Chrome reports it as `adapter.info.isFallbackAdapter`; the
 * older `adapter.isFallbackAdapter` is gone there, and some software adapters only show up in the vendor / architecture
 * strings.
 */
export function isSoftwareAdapter(
  info: { isFallbackAdapter?: boolean; vendor?: string; architecture?: string; device?: string; description?: string } | undefined,
  legacyIsFallbackAdapter?: boolean
): boolean {
  if (info?.isFallbackAdapter === true || legacyIsFallbackAdapter === true) return true
  return SOFTWARE_ADAPTER.test([info?.vendor, info?.architecture, info?.device, info?.description].filter(Boolean).join(' '))
}

let cached: Promise<WebGpuSupport> | undefined

export function detectWebGpuSupport(force = false): Promise<WebGpuSupport> {
  if (!cached || force) cached = probe()
  return cached
}

/**
 * The few WebGPU members the probe reads, typed here: apps compile this file from source and may not have the WebGPU
 * globals (`@webgpu/types`) in their TypeScript setup.
 */
type ProbedAdapter = { limits: Record<string, number>; features: Iterable<string>; info?: unknown }
type ProbedGpu = { requestAdapter(options?: { powerPreference?: 'high-performance' | 'low-power' }): Promise<ProbedAdapter | null> }

async function probe(): Promise<WebGpuSupport> {
  const nav = globalThis.navigator as unknown as { gpu?: ProbedGpu } | undefined
  if (!nav?.gpu) {
    return { supported: false, reason: 'navigator.gpu is unavailable (no WebGPU in this browser/context)' }
  }

  let adapter: ProbedAdapter | null = null
  try {
    adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' })
  } catch (err: any) {
    return { supported: false, reason: `requestAdapter threw: ${err?.message ?? err}` }
  }

  if (!adapter) {
    return { supported: false, reason: 'requestAdapter returned null (no compatible GPU adapter)' }
  }

  // `requestAdapterInfo` was removed in favour of the `info` getter; support both.
  const rawInfo: any = (adapter as any).info ?? (await (adapter as any).requestAdapterInfo?.()) ?? {}

  const l = adapter.limits
  return {
    supported: true,
    adapterInfo: {
      vendor: rawInfo.vendor ?? 'unknown',
      architecture: rawInfo.architecture ?? 'unknown',
      device: rawInfo.device ?? 'unknown',
      description: rawInfo.description ?? 'unknown'
    },
    features: [...adapter.features],
    limits: {
      maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
      maxBufferSize: l.maxBufferSize,
      maxComputeWorkgroupSizeX: l.maxComputeWorkgroupSizeX,
      maxComputeInvocationsPerWorkgroup: l.maxComputeInvocationsPerWorkgroup,
      maxStorageBuffersPerShaderStage: l.maxStorageBuffersPerShaderStage
    },
    isFallbackAdapter: isSoftwareAdapter(rawInfo, (adapter as any).isFallbackAdapter)
  }
}
