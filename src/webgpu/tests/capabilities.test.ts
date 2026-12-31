import { describe, expect, it } from 'vitest'

import { isSoftwareAdapter } from '../capabilities'

describe('isSoftwareAdapter', () => {
  it('reads the flag from adapter.info (current Chrome)', () => {
    expect(isSoftwareAdapter({ vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: true })).toBe(true)
    expect(isSoftwareAdapter({ vendor: 'intel', architecture: 'gen-7', isFallbackAdapter: false })).toBe(false)
  })

  it('still reads the old adapter.isFallbackAdapter', () => {
    expect(isSoftwareAdapter({ vendor: 'google', architecture: '' }, true)).toBe(true)
  })

  it('recognizes software rasterizers by name when no flag is set', () => {
    expect(isSoftwareAdapter({ vendor: 'google', architecture: 'swiftshader' })).toBe(true)
    expect(isSoftwareAdapter({ vendor: 'mesa', architecture: '', description: 'llvmpipe (LLVM 15.0.7, 256 bits)' })).toBe(true)
    expect(isSoftwareAdapter({ vendor: 'microsoft', architecture: '', description: 'Microsoft Basic Render Driver' })).toBe(true)
  })

  it('treats hardware adapters and empty info (Safari) as hardware', () => {
    expect(isSoftwareAdapter({ vendor: 'apple', architecture: 'common-3' })).toBe(false)
    expect(isSoftwareAdapter({ vendor: 'nvidia', architecture: 'kepler', description: 'NVIDIA GeForce GT 740M' })).toBe(false)
    expect(isSoftwareAdapter({})).toBe(false)
    expect(isSoftwareAdapter(undefined)).toBe(false)
  })
})
