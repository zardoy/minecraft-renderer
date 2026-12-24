import { describe, expect, it, vi } from 'vitest'
import { createOverlayReader } from '../overlayReader'

describe('createOverlayReader', () => {
  it('answers with the last reply and has one request out at a time', async () => {
    let now = 0
    const replies: Array<(overlay: { left: Record<string, string> }) => void> = []
    const request = vi.fn(async () => new Promise<{ left: Record<string, string> }>(resolve => replies.push(resolve)))
    const read = createOverlayReader(request, () => now)

    expect(read()).toEqual({})
    now = 1000
    read()
    expect(request).toHaveBeenCalledTimes(1) // the first is still unanswered

    replies[0]!({ left: { a: '1' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(read()).toEqual({ left: { a: '1' } })
    expect(request).toHaveBeenCalledTimes(2)

    replies[1]!({ left: { a: '2' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    now = 1100
    expect(read()).toEqual({ left: { a: '2' } })
    expect(request).toHaveBeenCalledTimes(2) // answered, but asked a moment ago
  })
})
