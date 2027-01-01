import PrismarineChatLoader from 'prismarine-chat'
import { expect, test } from 'vitest'
import { type Letter, splitLetters } from '../letters'
import { layOutLine, signColors, signSides, textParts } from '../signText'

const Chat = PrismarineChatLoader('1.21.4')
const letterOf = (text: string): Letter => ({
  place: text === ' ' ? undefined : { x: 0, y: 0, width: 1, height: 1 },
  left: 0,
  top: 7,
  width: 5,
  height: 7,
  advance: 6,
  isColored: false
})
const layOut = (line: unknown) => layOutLine(textParts(line, Chat), '#000000', letterOf)

test('the text of a sign before 1.20, from 1.20 and from 1.21.5 on', () => {
  expect(signSides({ Text1: '{"text":"a"}', Text2: 'null', Color: 'red', GlowingText: 1 })).toEqual({
    front: { lines: ['{"text":"a"}', 'null', undefined, undefined], dye: 'red', isGlowing: true }
  })
  const side = { messages: ['"a"', '""'], color: 'black', has_glowing_text: 0 }
  expect(signSides({ front_text: side, back_text: side }).back).toEqual({ lines: side.messages, dye: 'black', isGlowing: false })
  expect(signSides({})).toEqual({})
  for (const line of ['{"text":"a"}', '"a"', 'a', { text: 'a' }]) expect(textParts(line, Chat).map(({ text }) => text)).toEqual(['a'])
  for (const line of ['null', '""', '', undefined, null]) expect(textParts(line, Chat)).toEqual([])
})

test('parts take the style of the text they are in, and old format codes work', () => {
  const parts = textParts('{"text":"","color":"red","bold":true,"extra":[{"text":"a"},{"text":"b§9c§rd","color":"#123456","bold":false}]}', Chat)
  expect(parts.map(({ text, color, bold }) => [text, color, bold])).toEqual([
    ['a', 'red', true],
    ['b', '#123456', false],
    ['c', 'blue', undefined],
    ['d', '#123456', false]
  ])
})

test('dyed text is darker unless it glows, then it gets a line around it', () => {
  expect(signColors({ dye: 'white', isGlowing: false })).toEqual({ text: '#666666' })
  expect(signColors({ dye: 'white', isGlowing: true })).toEqual({ text: '#FFFFFF', outline: '#666666' })
  expect(signColors({ dye: 'black', isGlowing: true }).outline).toBe('#F0EBCC')
})

test('a line is in the middle and ends with the last word that fits', () => {
  expect(layOut('"ab"').map(({ x }) => x)).toEqual([-6, 0])
  expect(layOut('"12345 12345 12345 12345"')).toHaveLength(10)
  expect(layOut(`"${'a'.repeat(40)}"`)).toHaveLength(15)
})

test('bold letters are drawn twice, a line under the text is one piece', () => {
  expect(layOut('{"text":"a","bold":true}').map(({ x }) => x)).toEqual([-3.5, -2.5])
  const lines = layOut('{"text":"a b","underlined":true}').filter(item => 'line' in item)
  expect(lines).toEqual([{ line: 'under', x: -9, width: 18, color: '#000000' }])
})

test('letters that belong together are one picture', () => {
  expect(splitLetters('Hi, мир 河豚')).toEqual([...'Hi, мир 河豚'])
  expect(splitLetters('ae\u0301b')).toEqual(['a', 'e\u0301', 'b'])
  expect(splitLetters('a👩‍🚀b')).toEqual(['a', '👩‍🚀', 'b'])
  expect(splitLetters('سلام x')).toEqual(['سلام x'])
})
