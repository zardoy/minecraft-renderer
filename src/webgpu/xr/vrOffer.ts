import { HEADSET_BROWSER } from '../headsetBrowser'

/** `needs-webgl`: there is a headset, but this browser can't show WebGPU in it; the button says what to do. */
export type VrOffer = 'enter' | 'needs-webgl' | 'none'

type VrNavigator = { userAgent: string; xr?: { isSessionSupported(mode: 'immersive-vr'): Promise<boolean> } }

export async function vrOffer({ userAgent, xr }: VrNavigator, webGpuXr: boolean): Promise<VrOffer> {
  const supported = await xr?.isSessionSupported('immersive-vr').catch(() => false)
  if (!supported) return 'none'
  if (webGpuXr) return 'enter'
  // ordinary Android phones say yes to immersive VR too: no hint there about a headset nobody has
  return /Android/i.test(userAgent) && !HEADSET_BROWSER.test(userAgent) ? 'none' : 'needs-webgl'
}
