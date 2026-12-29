import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, brotliDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { isCompressible, precompress } from './precompress.mjs'

let folder
afterEach(() => folder && rmSync(folder, { recursive: true, force: true }))

describe('isCompressible', () => {
  it.each([
    ['app.js', 4096, true],
    ['style.css', 600, true],
    ['tiny.js', 100, false],
    ['logo.png', 90000, false],
    ['font.woff2', 90000, false],
  ])('%s at %i bytes -> %s', (file, size, expected) => {
    expect(isCompressible(file, size)).toBe(expected)
  })
})

describe('precompress', () => {
  it('writes .br and .gz that decode to the original and skips incompressible files', () => {
    folder = mkdtempSync(join(tmpdir(), 'precompress-'))
    mkdirSync(join(folder, 'assets'))
    const source = 'export const value = "synthetic";\n'.repeat(200)
    writeFileSync(join(folder, 'assets/app.js'), source)
    writeFileSync(join(folder, 'assets/logo.png'), Buffer.alloc(4096, 1))
    const written = precompress(folder).map((file) => file.slice(folder.length + 1).replaceAll('\\', '/')).sort()
    expect({
      written,
      gzip: gunzipSync(readFileSync(join(folder, 'assets/app.js.gz'))).toString(),
      brotli: brotliDecompressSync(readFileSync(join(folder, 'assets/app.js.br'))).toString(),
      pngVariants: existsSync(join(folder, 'assets/logo.png.gz')),
    }).toEqual({
      written: ['assets/app.js.br', 'assets/app.js.gz'],
      gzip: source,
      brotli: source,
      pngVariants: false,
    })
  })
})
