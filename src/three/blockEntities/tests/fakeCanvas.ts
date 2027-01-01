import { vi } from 'vitest'

/** For `vi.mock('../../../lib/utils')`: every letter is a white box, 5 wide and 7 high in a font of 10, and takes 6. */
export const drawnTexts: string[] = []

export const fakeUtils = () => ({
  loadImageFromUrl: vi.fn(async () => ({ width: 128, height: 128, close() {} })),
  createCanvas: (width: number, height: number) => ({
    getContext: () => ({
      canvas: { width, height },
      clearRect() {},
      drawImage() {},
      measureText: (text: string) => ({
        width: text.length * 24,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: text.length * 24 - 4,
        actualBoundingBoxAscent: 28,
        actualBoundingBoxDescent: 0
      }),
      fillText: (text: string) => drawnTexts.push(text),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) })
    })
  })
})
