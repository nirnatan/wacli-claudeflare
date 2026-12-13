import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./extract-wasm.mjs', import.meta.url))
const simd = Buffer.alloc(900, 1)
const fallback = Buffer.alloc(900, 2)

const bridgeSource = (blobs) =>
  [
    'function initSync() {}',
    'var forceNoSimd = false',
    ...blobs.map((blob) => `tryInit("${blob.toString('base64')}")`),
    'var __wasmSimdActive = simdUsed',
    'export { initSync }',
  ].join('\n')

function project(source) {
  const root = mkdtempSync(join(tmpdir(), 'extract-wasm-'))
  mkdirSync(join(root, 'scripts'))
  cpSync(script, join(root, 'scripts/extract-wasm.mjs'))
  mkdirSync(join(root, 'node_modules/whatsapp-rust-bridge/dist'), { recursive: true })
  writeFileSync(join(root, 'node_modules/whatsapp-rust-bridge/dist/index.js'), source)
  const run = () => spawnSync(process.execPath, [join(root, 'scripts/extract-wasm.mjs')], { encoding: 'utf8' })
  return { root, run }
}

test('writes the SIMD module and a loader that imports it statically', () => {
  const { root, run } = project(bridgeSource([simd, fallback]))
  assert.equal(run().status, 0)
  assert.deepEqual(readFileSync(join(root, 'src/gen/bridge-simd.wasm')), simd)
  const loader = readFileSync(join(root, 'src/gen/rust-bridge.js'), 'utf8')
  assert.match(loader, /^import wasmSimd from '\.\/bridge-simd\.wasm'/)
  assert.match(loader, /initSync\(\{ module: wasmSimd \}\)/)
  assert.ok(!loader.includes(simd.toString('base64')), 'the base64 blob must not stay in the loader')
})

test('a second run leaves the generated files untouched', () => {
  const { root, run } = project(bridgeSource([simd, fallback]))
  run()
  const files = ['src/gen/bridge-simd.wasm', 'src/gen/rust-bridge.js'].map((file) => join(root, file))
  const before = files.map((file) => statSync(file).mtimeMs)
  const second = run()
  assert.equal(second.status, 0)
  assert.match(second.stdout, /unchanged/)
  assert.deepEqual(files.map((file) => statSync(file).mtimeMs), before)
})

test('fails when the bridge no longer has exactly two WASM blobs', () => {
  const { run } = project(bridgeSource([simd]))
  const result = run()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /expected 2 wasm blobs, got 1/)
})

test('fails when the loader markers are gone', () => {
  const { run } = project('export function initSync() {}')
  const result = run()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /loader markers not found/)
})
