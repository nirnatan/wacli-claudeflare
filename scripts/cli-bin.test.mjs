import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startStub, TOKEN } from './cli-stub.mjs'

const BIN = new URL('../cli/wa.mjs', import.meta.url).pathname
const env = (extra) => ({ PATH: process.env.PATH, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'wa-cli-bin-')), ...extra })

async function wa(args, { env: environment, stdin = '' }) {
  const child = spawn(process.execPath, [BIN, ...args], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdin.end(stdin)
  const [code] = await once(child, 'close')
  return { code, stdout, stderr }
}

test('package.json names the executable, which has a shebang and can run', () => {
  const { bin } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(bin.wa, 'cli/wa.mjs')
  assert.match(readFileSync(BIN, 'utf8'), /^#!\/usr\/bin\/env node\n/)
  accessSync(BIN, constants.X_OK)
})

test('the program prints one document on stdout, nothing else anywhere, and exits with the answer\'s code', async () => {
  const stub = await startStub((request) => (request.url.includes('/chats/gone') ? { status: 404, body: '{"error":{"code":"not_found","message":"there is no such chat"}}' } : { body: '{"items":[]}' }))
  try {
    const ok = await wa(['chats', 'list'], { env: env({ WA_URL: stub.url, WA_TOKEN: TOKEN }) })
    assert.deepEqual([ok.code, ok.stdout, ok.stderr], [0, '{"items":[]}\n', ''])
    const missing = await wa(['chats', 'get', '--chat', 'gone'], { env: env({ WA_URL: stub.url, WA_TOKEN: TOKEN }) })
    assert.deepEqual([missing.code, missing.stdout], [4, ''])
    assert.equal(JSON.parse(missing.stderr).error.code, 'not_found')
    const usage = await wa(['chats', 'list', '--bogus'], { env: env({}) })
    assert.deepEqual([usage.code, usage.stdout], [2, ''])
  } finally {
    await stub.close()
  }
})

test('reads the token from a pipe in login, then runs on the file alone', async () => {
  const stub = await startStub(() => ({ body: '{"items":[]}' }))
  try {
    const environment = env({})
    const login = await wa(['login', '--url', stub.url, '--token-stdin'], { env: environment, stdin: `${TOKEN}\n` })
    assert.equal(login.code, 0)
    const result = await wa(['chats', 'list'], { env: environment })
    assert.equal(result.code, 0)
    assert.equal(stub.requests[0].headers.authorization, `Bearer ${TOKEN}`)
    assert.equal(`${login.stdout}${login.stderr}${result.stdout}${result.stderr}`.includes(TOKEN), false)
  } finally {
    await stub.close()
  }
})

test('a reader that has gone away is not an error: no stack trace, nothing on stderr', async () => {
  const child = spawn(process.execPath, [BIN, '--help'], { env: env({}), stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.destroy() // `| head` closing the pipe before the program writes
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  await once(child, 'close')
  assert.equal(stderr, '')
})

test('a login whose write fails after the temporary file was created leaves no file behind', { skip: process.platform === 'win32' }, async () => {
  const environment = env({})
  const child = spawn('/bin/sh', ['-c', 'ulimit -f 0; exec "$0" "$@"', process.execPath, BIN, 'login', '--url', 'https://example.test', '--token-stdin'], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] }) // no byte may be written to a file: the open succeeds and the write fails
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdin.end(TOKEN)
  const [code] = await once(child, 'close')
  assert.equal(code, 2)
  assert.match(JSON.parse(stderr).error.message, /could not be written \(EFBIG\)$/)
  assert.deepEqual(readdirSync(join(environment.XDG_CONFIG_HOME, 'wa-cli')), [])
})
