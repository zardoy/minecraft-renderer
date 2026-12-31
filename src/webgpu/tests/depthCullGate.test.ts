import { describe, expect, it } from 'vitest'
import { DepthCullGate } from '../depthCullGate'

const PIXELS = 1_000_000 // worth it from 60k faces

describe('DepthCullGate', () => {
  it('stays off while too little is drawn to hide enough', () => {
    const gate = new DepthCullGate()
    for (let t = 0; t < 10_000; t += 500) gate.update(50_000, 0, PIXELS, t)
    expect(gate.isActive('auto')).toBe(false)
  })

  it('stays on while it hides enough', () => {
    const gate = new DepthCullGate()
    gate.update(300_000, 0, PIXELS, 0)
    expect(gate.isActive('auto')).toBe(true)
    for (let t = 500; t < 10_000; t += 500) gate.update(100_000, 200_000, PIXELS, t)
    expect(gate.isActive('auto')).toBe(true)
  })

  it('does not judge by counts from before the switch', () => {
    const gate = new DepthCullGate()
    gate.update(300_000, 0, PIXELS, 0)
    gate.update(300_000, 0, PIXELS, 250)
    gate.update(300_000, 0, PIXELS, 500)
    expect(gate.isActive('auto')).toBe(true)
  })

  it('gives up when it hides too little and tries again only later', () => {
    const gate = new DepthCullGate()
    const switches: number[] = []
    let was = false
    for (let t = 0; t < 20_000; t += 250) {
      gate.update(300_000, gate.isActive('auto') ? 10_000 : 0, PIXELS, t)
      if (gate.isActive('auto') !== was) switches.push(t)
      was = gate.isActive('auto')
    }
    // on for under a second, then off for 5
    expect(switches.length).toBeGreaterThanOrEqual(4)
    expect(switches[1]! - switches[0]!).toBeLessThan(1000)
    expect(switches[2]! - switches[1]!).toBeGreaterThanOrEqual(5000)
  })

  it('can be forced', () => {
    const gate = new DepthCullGate()
    expect(gate.isActive('on')).toBe(true)
    gate.update(300_000, 0, PIXELS, 0)
    expect(gate.isActive('off')).toBe(false)
  })
})
