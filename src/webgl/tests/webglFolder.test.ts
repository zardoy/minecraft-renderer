import { readdirSync, readFileSync } from 'fs'
import path from 'path'
import { expect, test } from 'vitest'

const src = path.join(__dirname, '../..')
const sources = (folder: string) =>
  (readdirSync(path.join(src, folder), { recursive: true }) as string[])
    .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .map(file => path.join(folder, file).replaceAll('\\', '/'))

/** Types may come from there (what a shared part needs from the renderer that hosts it), code may not. */
const takesCodeFromWebgl = (file: string) =>
  readFileSync(path.join(src, file), 'utf8')
    .split('\n')
    .some(line => /(from|import\() ?'[^']*\/webgl\//.test(line) && !/^(import|export) type /.test(line))

test('what both renderers use and WebGPU work without the WebGL folder', () => {
  const files = [...sources('three'), ...sources('webgpu')]
  expect(files.length).toBeGreaterThan(100)
  expect(files.filter(takesCodeFromWebgl)).toEqual(['webgpu/graphicsBackendAuto.ts'])
})
