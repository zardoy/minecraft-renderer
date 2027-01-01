import { afterEach, expect, test, vi } from 'vitest'
import { timelineSize } from './frameStats'

const page = (windowWidth: number, bodyWidth: number) => {
  vi.stubGlobal('window', { innerWidth: windowWidth })
  vi.stubGlobal('document', { body: { clientWidth: bodyWidth } })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test('the FPS bar has room for the refresh rate unless the page itself is narrow', () => {
  page(393, 393)
  expect(timelineSize(true).width).toBe(96)
  // phone held upright, the client shows the game turned
  page(393, 695)
  expect(timelineSize(true).width).toBe(128)
  page(1280, 1280)
  expect(timelineSize(true).width).toBe(128)
})
