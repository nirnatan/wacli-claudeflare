import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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

function project(source, layout = 'pnpm') {
  const root = mkdtempSync(join(tmpdir(), 'extract-wasm-'))
  mkdirSync(join(root, 'scripts'))
  cpSync(script, join(root, 'scripts/extract-wasm.mjs'))
  const modules = layout === 'pnpm' ? join(root, 'node_modules/.pnpm/baileys@7/node_modules') : join(root, 'node_modules') // pnpm puts the bridge beside Baileys, not at the top
  const pkg = (name, fields) => {
    mkdirSync(join(modules, name, 'dist'), { recursive: true })
    writeFileSync(join(modules, name, 'package.json'), JSON.stringify({ name, type: 'module', ...fields }))
  }
  pkg('baileys', { dependencies: { 'whatsapp-rust-bridge': '0.5.4' } })
  pkg('whatsapp-rust-bridge', { exports: { '.': { import: './dist/index.js' } } })
  writeFileSync(join(modules, 'whatsapp-rust-bridge/dist/index.js'), source)
  if (layout === 'pnpm') symlinkSync(join(modules, 'baileys'), join(root, 'node_modules/baileys'))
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

test('finds the bridge in a flat node_modules too', () => {
  const { root, run } = project(bridgeSource([simd, fallback]), 'flat')
  assert.equal(run().status, 0)
  assert.deepEqual(readFileSync(join(root, 'src/gen/bridge-simd.wasm')), simd)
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
