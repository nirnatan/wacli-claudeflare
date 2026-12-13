// Turns whatsapp-rust-bridge's inlined base64 WASM into static .wasm imports workerd can load.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
mkdirSync('src/gen', { recursive: true })
const src = readFileSync('node_modules/whatsapp-rust-bridge/dist/index.js', 'utf8')
const lines = src.split('\n')
const start = lines.findIndex(l => l.startsWith('var forceNoSimd'))
const end = lines.findIndex(l => l.startsWith('var __wasmSimdActive'))
const blobs = [...lines.slice(start, end).join('\n').matchAll(/"([A-Za-z0-9+/=]{1000,})"/g)].map(m => Buffer.from(m[1], 'base64'))
if (blobs.length !== 2) throw new Error('expected 2 wasm blobs, got ' + blobs.length)
writeFileSync('src/gen/bridge-simd.wasm', blobs[0])
writeFileSync('src/gen/bridge-nosimd.wasm', blobs[1])
const patched = [
  "import wasmSimd from './bridge-simd.wasm'",
  ...lines.slice(0, start),
  'initSync({ module: wasmSimd })',
  'var simdUsed = true',
  ...lines.slice(end)
].join('\n')
writeFileSync('src/gen/rust-bridge.js', patched)
console.log('simd wasm', blobs[0].length, 'nosimd wasm', blobs[1].length)
