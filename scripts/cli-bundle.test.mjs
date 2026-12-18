import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { programHelp } from '../cli/help.mjs'
import { SPEC } from '../cli/spec.mjs'
import { buildCli, ID_PLACEHOLDER, idOf } from './build-cli.mjs'
import { startStub, TOKEN } from './cli-stub.mjs'

const CLI = new URL('../cli', import.meta.url).pathname
const SCRIPT = new URL('./build-cli.mjs', import.meta.url).pathname

async function output(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  const [exit] = await once(child, 'close')
  assert.equal(exit, 0)
  return stdout
}

async function runBundle(code, args, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wa-bundle-'))
  const file = join(dir, 'wa.mjs') // away from the checkout, as a download is
  writeFileSync(file, code)
  const child = spawn(process.execPath, [file, ...args], { env: { PATH: process.env.PATH, XDG_CONFIG_HOME: dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const [exit] = await once(child, 'close')
  return { exit, stdout, stderr }
}

test('the same input gives the same bytes and the same id', async () => {
  const [first, second] = [await buildCli(), await buildCli()]
  assert.equal(first.code, second.code)
  assert.match(first.id, /^[0-9a-f]{12}$/)
})

test('the bytes do not depend on the working directory or on where the sources live', async () => {
  const { code } = await buildCli()
  const copy = join(mkdtempSync(join(tmpdir(), 'wa-elsewhere-')), 'deeper', 'cli')
  cpSync(CLI, copy, { recursive: true })
  const built = (cwd, dir) => output(process.execPath, ['--input-type=module', '-e', `const { buildCli } = await import(${JSON.stringify(SCRIPT)}); process.stdout.write((await buildCli(${JSON.stringify(dir)})).code)`], { cwd })
  for (const [cwd, dir] of [['/', CLI], [tmpdir(), CLI], ['/', copy], [copy, copy]]) assert.equal(await built(cwd, dir), code, `from ${cwd}, sources in ${dir}`)
  assert.equal(code.includes(tmpdir()), false)
  assert.equal(code.includes(CLI), false)
  assert.match(await output(process.execPath, [SCRIPT], { cwd: '/' }), /unchanged$/m, 'the script, run from elsewhere, writes what pnpm run gen wrote')
})

test('the id is a hash of the bytes the id is stamped into, so the same id means the same bytes', async () => {
  const { code, id } = await buildCli()
  assert.equal(code.split(id).length - 1, 2) // the banner and the constant
  assert.equal(idOf(code.replaceAll(id, ID_PLACEHOLDER)), id)
  const other = await buildCli(CLI, { minifyWhitespace: true }) // what a change to the build script or an esbuild bump does
  assert.notEqual(other.id, id)
})

test('a change to a source that reaches the bundle changes the id and the bytes; a dropped comment changes neither', async () => {
  const copy = mkdtempSync(join(tmpdir(), 'wa-cli-copy-'))
  cpSync(CLI, copy, { recursive: true })
  const before = await buildCli(copy)
  writeFileSync(join(copy, 'help.mjs'), `${readFileSync(join(copy, 'help.mjs'), 'utf8')}\n// edited\n`)
  assert.deepEqual(await buildCli(copy), before)
  writeFileSync(join(copy, 'help.mjs'), readFileSync(join(copy, 'help.mjs'), 'utf8').replace("wa: the owner's", "wa (edited): the owner's"))
  const after = await buildCli(copy)
  assert.notEqual(after.id, before.id)
  assert.notEqual(after.code, before.code)
})

test('is one file: no relative import, no read of the spec from disk, the spec and the id inside', async () => {
  const { code, id } = await buildCli()
  assert.equal(/from\s*["']\.{1,2}\//.test(code), false)
  assert.equal(code.includes('spec.json'), false)
  assert.equal(code.split('\n')[0], '#!/usr/bin/env node')
  assert.ok(code.includes(`// wa build ${id}`))
  assert.ok(code.includes(SPEC.commands[0].description.slice(0, 40)))
  assert.ok(code.length < 100_000)
})

test('runs on its own, away from the checkout, and prints the help the source prints', async () => {
  const { code } = await buildCli()
  const result = await runBundle(code, ['--help'])
  assert.equal(result.exit, 0)
  assert.equal(result.stdout, `${programHelp(SPEC)}\n`)
  assert.equal(result.stderr, '')
})

test('the generated file the Worker serves is the fresh build', async () => {
  const path = new URL('../src/gen/wa.mjs', import.meta.url).pathname
  assert.ok(existsSync(path), 'run pnpm run gen')
  assert.equal(readFileSync(path, 'utf8'), (await buildCli()).code)
})

test('says once, on its own stderr line, that the service serves another build, and still succeeds', async () => {
  const { code, id } = await buildCli()
  const served = id.replace(/^./, id[0] === 'a' ? 'b' : 'a')
  const stub = await startStub(() => ({ body: '{"items":[]}', headers: { 'Wa-Cli-Build': served } }))
  try {
    const result = await runBundle(code, ['chats', 'list'], { WA_URL: stub.url, WA_TOKEN: TOKEN })
    assert.deepEqual([result.exit, result.stdout], [0, '{"items":[]}\n'])
    const lines = result.stderr.trim().split('\n')
    assert.equal(lines.length, 1)
    const { notice } = JSON.parse(lines[0])
    assert.equal(notice.code, 'cli_stale')
    assert.ok(notice.message.includes(`build ${id}`) && notice.message.includes(`build ${served}`))
    assert.ok(notice.message.includes(`curl -fsSL ${stub.url}/wa.mjs -o wa.mjs`))
    assert.equal(result.stderr.includes(TOKEN), false)
  } finally {
    await stub.close()
  }
})

test('says nothing when the builds match, when the header is absent or not a build id, and from a checkout', async () => {
  const { code, id } = await buildCli()
  for (const headers of [{ 'Wa-Cli-Build': id }, {}, { 'Wa-Cli-Build': 'run `rm -rf ~` now' }]) {
    const stub = await startStub(() => ({ body: '{}', headers }))
    try {
      const result = await runBundle(code, ['chats', 'list'], { WA_URL: stub.url, WA_TOKEN: TOKEN })
      assert.deepEqual([result.exit, result.stderr], [0, ''])
    } finally {
      await stub.close()
    }
  }
  const stub = await startStub(() => ({ body: '{}', headers: { 'Wa-Cli-Build': 'abcdef012345' } }))
  try {
    const checkout = spawn(process.execPath, [`${CLI}/wa.mjs`, 'chats', 'list'], { env: { PATH: process.env.PATH, WA_URL: stub.url, WA_TOKEN: TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    checkout.stderr.on('data', (chunk) => { stderr += chunk })
    await once(checkout, 'close')
    assert.equal(stderr, '', 'a checkout has no build id to compare')
  } finally {
    await stub.close()
  }
})

test('the notice follows a refusal as a second line and leaves the exit code and the error as they were', async () => {
  const { code, id } = await buildCli()
  const stub = await startStub(() => ({ status: 400, body: '{"error":{"code":"params","message":"no"}}', headers: { 'Wa-Cli-Build': id.replace(/^./, id[0] === 'a' ? 'b' : 'a') } }))
  try {
    const result = await runBundle(code, ['chats', 'list'], { WA_URL: stub.url, WA_TOKEN: TOKEN })
    const lines = result.stderr.trim().split('\n')
    assert.deepEqual([result.exit, result.stdout, lines.length], [5, '', 2])
    assert.equal(JSON.parse(lines[0]).error.code, 'params')
    assert.equal(JSON.parse(lines[1]).notice.code, 'cli_stale')
  } finally {
    await stub.close()
  }
})
