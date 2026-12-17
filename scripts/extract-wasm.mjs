// Turns whatsapp-rust-bridge's inlined base64 WASM into a static .wasm import that workerd can load.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const outDir = `${root}src/gen`
mkdirSync(outDir, { recursive: true })

const baileys = pathToFileURL(realpathSync(`${root}node_modules/baileys/package.json`))
const bridge = join(dirname(findPackageJSON('whatsapp-rust-bridge', baileys)), 'dist/index.js') // resolved as Baileys imports it, since pnpm does not hoist it; its exports hide dist/index.js
const lines = readFileSync(bridge, 'utf8').split('\n')
const start = lines.findIndex((l) => l.startsWith('var forceNoSimd'))
const end = lines.findIndex((l) => l.startsWith('var __wasmSimdActive'))
if (start === -1 || end === -1 || end < start) {
  throw new Error('whatsapp-rust-bridge layout changed: loader markers not found')
}

const blobs = [...lines.slice(start, end).join('\n').matchAll(/"([A-Za-z0-9+/=]{1000,})"/g)].map((m) =>
  Buffer.from(m[1], 'base64'),
)
if (blobs.length !== 2) throw new Error(`expected 2 wasm blobs, got ${blobs.length}`)

// `wrangler dev` watches src/ and reruns this script on every change, so an unconditional write loops forever.
function writeIfChanged(path, content) {
  const next = Buffer.from(content)
  if (existsSync(path) && readFileSync(path).equals(next)) return false
  writeFileSync(path, next)
  return true
}

const wrote = [
  writeIfChanged(`${outDir}/bridge-simd.wasm`, blobs[0]),
  writeIfChanged(
    `${outDir}/rust-bridge.js`,
    [
      "import wasmSimd from './bridge-simd.wasm'",
      ...lines.slice(0, start),
      'initSync({ module: wasmSimd })',
      'var simdUsed = true',
      ...lines.slice(end),
    ].join('\n'),
  ),
]
console.log(`bridge-simd.wasm ${blobs[0].length} bytes, ${wrote.some(Boolean) ? 'written' : 'unchanged'}`)
