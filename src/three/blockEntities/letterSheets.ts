import accented from 'mc-assets/dist/other-textures/latest/font/accented.png'
import ascii from 'mc-assets/dist/other-textures/latest/font/ascii.png'
import nonLatin from 'mc-assets/dist/other-textures/latest/font/nonlatin_european.png'

/** Pictures with the letters of the game, 16 in a row. */
export type LetterSheet = { url: string; cellWidth: number; cellHeight: number; /** Rows above the line the text stands on. */ ascent: number }

const ASCII: LetterSheet = { url: ascii, cellWidth: 8, cellHeight: 8, ascent: 7 }
const ACCENTED: LetterSheet = { url: accented, cellWidth: 9, cellHeight: 12, ascent: 10 }
const NON_LATIN: LetterSheet = { url: nonLatin, cellWidth: 8, cellHeight: 8, ascent: 7 }

const asciiRows = Object.fromEntries(
  [2, 3, 4, 5, 6, 7].map(row => [row, Array.from({ length: row === 7 ? 15 : 16 }, (_, column) => String.fromCodePoint(row * 16 + column)).join('')])
)

const ACCENTED_ROWS: Record<number, string> = {
  0: 'ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏ',
  1: 'ÐÑÒÓÔÕÖÙÚÛÜÝàáâã',
  2: 'äåæçìíîïñòóôõöùú',
  3: 'ûüýÿĀāĂăĄąĆćĈĉĊċ',
  4: 'ČčĎďĐđĒēĔĕĖėĘęĚě',
  5: 'ĜĝḠḡĞğĠġĢģĤĥĦħĨĩ',
  6: 'ĪīĬĭĮįİıĴĵĶķĹĺĻļ',
  7: 'ĽľĿŀŁłŃńŅņŇňŊŋŌō',
  8: 'ŎŏŐőŒœŔŕŖŗŘřŚśŜŝ',
  9: 'ŞşŠšŢţŤťŦŧŨũŪūŬŭ',
  10: 'ŮůŰűŲųŴŵŶŷŸŹźŻżŽ',
  12: 'ΐΪΫάέήίΰϊϋόύώЀЁЃ',
  13: 'ЇЌЍЎЙйѐёђѓїћќѝўџ',
  14: 'Ґґ'
}

/** A space: not taken from there. */
const NON_LATIN_ROWS: Record<number, string> = {
  0: '¡‰ ·₴≠¿×ØÞһðøþΑΒ',
  1: 'ΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣ',
  2: 'ΤΥΦΧΨΩαβγδεζηθικ',
  3: 'λμνξοπρςστυφχψωЂ',
  4: 'ЅІЈЉЊЋАБВГДЕЖЗИК',
  5: 'ЛМНОПРСТУФХЦЧШЩЪ',
  6: 'ЫЬЭЮЯабвгдежзикл',
  7: 'мнопрстуфхцчшщъы',
  8: 'ьэюяєѕіјљњ–—‘’“”',
  9: '„…⁊←↑→↓⇄',
  17: '             ♠♣♥',
  18: '♦♩♪♫♬♭♮♯',
  19: ' ✔❄❌❤⭐'
}

export const letterPlaces = new Map<string, { sheet: LetterSheet; x: number; y: number }>()
for (const [sheet, rows] of [[NON_LATIN, NON_LATIN_ROWS] as const, [ACCENTED, ACCENTED_ROWS] as const, [ASCII, asciiRows] as const]) {
  for (const [row, letters] of Object.entries(rows)) {
    for (const [column, letter] of [...letters].entries()) {
      if (letter !== ' ') letterPlaces.set(letter, { sheet, x: column * sheet.cellWidth, y: Number(row) * sheet.cellHeight })
    }
  }
}
