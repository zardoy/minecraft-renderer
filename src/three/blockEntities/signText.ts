import type { ChatMessage } from 'prismarine-chat'
import type { Letter } from './letters'
import { splitLetters } from './letters'
import type { Rgb } from './quadList'

/** One side of a sign. */
export type SignSide = { lines: unknown[]; dye: string; isGlowing: boolean }

type Style = { color?: string; bold?: boolean; italic?: boolean; underlined?: boolean; strikethrough?: boolean }
export type TextPart = Style & { text: string }

/** Something to draw, in pixels of the font: x from the middle of the sign, y up from the line the text stands on. */
export type PlacedLetter =
  | { letter?: Letter; x: number; color: string; isItalic: boolean }
  | { line: 'under' | 'through'; x: number; width: number; color: string }

/** A line takes 90 pixels of the font. What does not fit is cut off after a word, like in the game. */
const MAX_LINE_WIDTH = 90

const TEXT_COLORS: Record<string, string> = {
  black: '#000000',
  dark_blue: '#0000AA',
  dark_green: '#00AA00',
  dark_aqua: '#00AAAA',
  dark_red: '#AA0000',
  dark_purple: '#AA00AA',
  gold: '#FFAA00',
  gray: '#AAAAAA',
  dark_gray: '#555555',
  blue: '#5555FF',
  green: '#55FF55',
  aqua: '#55FFFF',
  red: '#FF5555',
  light_purple: '#FF55FF',
  yellow: '#FFFF55',
  white: '#FFFFFF'
}

/** Dyes on signs: other colours than those of the same name in a text. */
const DYE_COLORS: Record<string, string> = {
  white: '#FFFFFF',
  orange: '#FF681F',
  magenta: '#FF00FF',
  light_blue: '#9AC0CD',
  yellow: '#FFFF00',
  lime: '#BFFF00',
  pink: '#FF69B4',
  gray: '#808080',
  light_gray: '#D3D3D3',
  cyan: '#00FFFF',
  purple: '#A020F0',
  blue: '#0000FF',
  brown: '#8B4513',
  green: '#00FF00',
  red: '#FF0000',
  black: '#000000'
}
const GLOWING_BLACK_OUTLINE = '#F0EBCC'

const FORMAT_CODES = '0123456789abcdef'
const FORMAT_COLORS = [
  'black',
  'dark_blue',
  'dark_green',
  'dark_aqua',
  'dark_red',
  'dark_purple',
  'gold',
  'gray',
  'dark_gray',
  'blue',
  'green',
  'aqua',
  'red',
  'light_purple',
  'yellow',
  'white'
]

export const rgbOf = (hex: string): Rgb => {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255]
}

const darkened = (hex: string): string =>
  `#${rgbOf(hex)
    .map(part =>
      Math.floor(part * 255 * 0.4)
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`

/** The colour of text without one of its own, and of the line around glowing text. */
export function signColors({ dye, isGlowing }: Pick<SignSide, 'dye' | 'isGlowing'>): { text: string; outline?: string } {
  const color = DYE_COLORS[dye] ?? DYE_COLORS.black!
  if (!isGlowing) return { text: darkened(color) }
  return { text: color, outline: color === DYE_COLORS.black ? GLOWING_BLACK_OUTLINE : darkened(color) }
}

/** The text of a sign from its (simplified) block data, in the format of any version. */
export function signSides(data: any): { front?: SignSide; back?: SignSide } {
  const side = (text: any): SignSide | undefined => text?.messages && { lines: text.messages, dye: text.color || 'black', isGlowing: !!text.has_glowing_text }
  if (data.front_text || data.back_text) return { front: side(data.front_text), back: side(data.back_text) }
  const lines = [data.Text1, data.Text2, data.Text3, data.Text4]
  return lines.some(Boolean) ? { front: { lines, dye: data.Color || 'black', isGlowing: !!data.GlowingText } } : {}
}

/** `line`: JSON as a string, or the text itself since 1.21.5. */
export function textParts(line: unknown, Chat: typeof ChatMessage): TextPart[] {
  let content = line
  if (typeof line === 'string' && /^\s*[{["]/.test(line)) {
    try {
      content = JSON.parse(line)
    } catch {
      // then it is what is written there
    }
  }
  if (!content || content === 'null' || (typeof content !== 'string' && typeof content !== 'object')) return []
  const parts: TextPart[] = []
  const walk = (component: any, parent: Style) => {
    const style: Style = {
      color: component.color ?? parent.color,
      bold: component.bold ?? parent.bold,
      italic: component.italic ?? parent.italic,
      underlined: component.underlined ?? parent.underlined,
      strikethrough: component.strikethrough ?? parent.strikethrough
    }
    if (component.text !== undefined && component.text !== null) parts.push(...withFormatCodes(String(component.text), style))
    for (const child of component.extra ?? []) walk(child, style)
  }
  walk(new Chat(content as any), {})
  return parts.filter(({ text }) => text)
}

/** "§4red" */
function withFormatCodes(text: string, style: Style): TextPart[] {
  const [first, ...rest] = text.split('§')
  const parts: TextPart[] = [{ ...style, text: first! }]
  let current = style
  for (const piece of rest) {
    const code = piece[0]?.toLowerCase() ?? ''
    const color = FORMAT_COLORS[code ? FORMAT_CODES.indexOf(code) : -1]
    if (color) current = { color }
    else if (code === 'r') current = style
    else if (code === 'l') current = { ...current, bold: true }
    else if (code === 'o') current = { ...current, italic: true }
    else if (code === 'n') current = { ...current, underlined: true }
    else if (code === 'm') current = { ...current, strikethrough: true }
    parts.push({ ...current, text: piece.slice(1) })
  }
  return parts
}

/** Puts one line in the middle. `letterOf` gives nothing when it has no room for another letter. */
export function layOutLine(parts: TextPart[], defaultColor: string, letterOf: (text: string) => Letter | undefined): PlacedLetter[] {
  type Laid = { letter: Letter; part: TextPart; advance: number; isSpace: boolean }
  let laid: Laid[] = []
  let width = 0
  let fits = 0
  for (const part of parts) {
    for (const text of splitLetters(part.text.replaceAll('\n', ' '))) {
      const letter = letterOf(text)
      if (!letter) continue
      laid.push({ letter, part, advance: letter.advance + (part.bold ? 1 : 0), isSpace: text === ' ' })
      width += laid.at(-1)!.advance
      if (width <= MAX_LINE_WIDTH) fits = laid.length
    }
  }
  if (fits < laid.length) {
    const lastSpace = laid.slice(0, fits + 1).findLastIndex(({ isSpace }) => isSpace)
    laid = laid.slice(0, lastSpace > 0 ? lastSpace : fits)
    width = laid.reduce((sum, { advance }) => sum + advance, 0)
  }

  const placed: PlacedLetter[] = []
  let x = -width / 2
  for (const { letter, part, advance } of laid) {
    const color = (part.color && (TEXT_COLORS[part.color.toLowerCase()] ?? (/^#[\da-f]{6}$/i.test(part.color) ? part.color : undefined))) || defaultColor
    if (letter.place) {
      placed.push({ letter, x, color, isItalic: !!part.italic })
      // the game makes letters bold by drawing them twice
      if (part.bold) placed.push({ letter, x: x + 1, color, isItalic: !!part.italic })
    }
    for (const [line, isThere] of [['under', part.underlined] as const, ['through', part.strikethrough] as const]) {
      if (!isThere) continue
      const last = placed.findLast(item => 'line' in item && item.line === line)
      if (last && 'line' in last && last.color === color && Math.abs(last.x + last.width - x) < 0.01) last.width += advance
      else placed.push({ line, x, width: advance, color })
    }
    x += advance
  }
  return placed
}
