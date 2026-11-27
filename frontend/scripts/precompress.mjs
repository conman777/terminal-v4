// Writes .gz and .br copies of compressible build output next to the originals
// so the Rust server can serve them with Content-Encoding instead of
// compressing (or not compressing) on every request.
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const COMPRESSIBLE = new Set([
  '.css', '.html', '.js', '.json', '.map', '.mjs', '.svg', '.txt', '.wasm', '.webmanifest', '.xml',
])
export const MIN_BYTES = 512

export function isCompressible(file, size) {
  return COMPRESSIBLE.has(extname(file).toLowerCase()) && size >= MIN_BYTES
}

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile()) yield path
  }
}

export function precompress(directory) {
  const written = []
  for (const file of walk(directory)) {
    if (!isCompressible(file, statSync(file).size)) continue
    const original = readFileSync(file)
    const variants = [
      ['.br', brotliCompressSync(original, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: original.length } })],
      ['.gz', gzipSync(original, { level: 9 })],
    ]
    for (const [suffix, bytes] of variants) {
      if (bytes.length >= original.length) continue
      writeFileSync(file + suffix, bytes)
      written.push(file + suffix)
    }
  }
  return written
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = resolve(process.argv[2] ?? 'dist')
  const written = precompress(target)
  console.log(`precompress: wrote ${written.length} files under ${target}`)
}
