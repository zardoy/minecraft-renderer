import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const obj = readFileSync(new URL('models/enderman.obj', import.meta.url), 'utf8')
const corners = (part: string) => {
  const lines = obj.split(/^o /m).find(p => p.startsWith(part + '\n'))!
  return lines.match(/^v .*$/gm)!.map(v => v.split(' ').slice(1).map(Number))
}

test('the jaw of the enderman fills its transparent mouth, and the head is on the body', () => {
  // the same box: the pixels of the jaw are exactly where the texture of the head has holes
  expect(corners('Head layer')).toEqual(corners('Head'))
  const heights = (part: string) => corners(part).map(([, y]) => y!)
  expect(Math.min(...heights('Head'))).toBe(Math.max(...heights('Body')))
})
