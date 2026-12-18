import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { run } from '../cli/main.mjs'
import { runCli, startStub, TOKEN } from './cli-stub.mjs'

const BYTES = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) & 0xff))
const SHA256 = createHash('sha256').update(BYTES).digest('base64')
const FILE = { headers: { 'Content-Type': 'image/jpeg' }, body: BYTES }
const CHECKED = { headers: { ...FILE.headers, 'Wa-Sha256': SHA256 }, body: BYTES }
const folder = () => mkdtempSync(join(tmpdir(), 'wa-media-'))

async function download(argv, answer, env = {}) {
  const stub = await startStub(() => answer)
  try {
    return { ...(await runCli(run, argv, { env: { WA_URL: stub.url, WA_TOKEN: TOKEN, ...env } })), requests: stub.requests }
  } finally {
    await stub.close()
  }
}

test('writes the file to --out, byte for byte, and says so in one JSON line', async () => {
  const out = join(folder(), 'photo.jpg')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], FILE)
  assert.equal(result.exit, 0)
  assert.deepEqual(JSON.parse(result.stdout), { saved: true, file: out, bytes: 70_000, mime: 'image/jpeg' })
  assert.deepEqual(readFileSync(out), BYTES)
  assert.equal(result.stderr, '')
  assert.deepEqual(readdirSync(join(out, '..')), ['photo.jpg']) // no temporary file is left
  assert.equal(statSync(out).mode & 0o077, 0, 'private to the user')
})

test('asks the route of the message, accepts anything, and never sends the output flags', async () => {
  const out = join(folder(), 'a.bin')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out, '--overwrite'], FILE)
  const [request] = result.requests
  assert.equal(request.url, '/v1/accounts/default/messages/msg_abc/media')
  assert.equal(request.method, 'GET')
  assert.equal(request.headers.accept, '*/*')
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(`${result.stdout}${result.stderr}`.includes(TOKEN), false)
})

test('needs --out, and a message', async () => {
  for (const argv of [['media', 'get', '--message', 'msg_abc'], ['media', 'get', '--out', join(folder(), 'x')]]) {
    const result = await download(argv, FILE)
    assert.equal(result.exit, 2)
    assert.match(JSON.parse(result.stderr).error.message, /is required/)
    assert.equal(result.requests.length, 0)
  }
})

test('never writes to the terminal: - is refused, with nothing requested', async () => {
  for (const out of ['-', '']) {
    const result = await download(['media', 'get', '--message', 'msg_abc', `--out=${out}`], FILE)
    assert.equal(result.exit, 2)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_usage')
    assert.equal(result.stdout, '')
    assert.equal(result.requests.length, 0)
  }
})

test('does not replace a file that is there, and asks for nothing when it is', async () => {
  const out = join(folder(), 'mine.txt')
  writeFileSync(out, 'keep me')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], FILE)
  assert.equal(result.exit, 2)
  assert.match(JSON.parse(result.stderr).error.message, /add --overwrite/)
  assert.equal(readFileSync(out, 'utf8'), 'keep me')
  assert.equal(result.requests.length, 0)
})

test('does not follow a link that is there either, and replaces a file only with --overwrite', async () => {
  const dir = folder()
  const target = join(dir, 'target.txt')
  writeFileSync(target, 'keep me')
  const link = join(dir, 'link.txt')
  symlinkSync(target, link)
  const refused = await download(['media', 'get', '--message', 'msg_abc', '--out', link], FILE)
  assert.equal(refused.exit, 2)
  assert.equal(readFileSync(target, 'utf8'), 'keep me')
  const replaced = await download(['media', 'get', '--message', 'msg_abc', '--out', target, '--overwrite'], FILE)
  assert.equal(replaced.exit, 0)
  assert.deepEqual(readFileSync(target), BYTES)
})

test('loses a race for the name: a file that appears while it downloads is not replaced', async () => {
  const out = join(folder(), 'race.bin')
  const stub = await startStub(() => {
    writeFileSync(out, 'someone else') // arrives after the check, before the move
    return FILE
  })
  try {
    const result = await runCli(run, ['media', 'get', '--message', 'msg_abc', '--out', out], { env: { WA_URL: stub.url, WA_TOKEN: TOKEN } })
    assert.equal(result.exit, 2)
    assert.equal(readFileSync(out, 'utf8'), 'someone else')
    assert.deepEqual(readdirSync(join(out, '..')), ['race.bin'])
  } finally {
    await stub.close()
  }
})

test('saves nothing when the folder is not there, and says what to check', async () => {
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', join(folder(), 'missing', 'x.bin')], FILE)
  assert.equal(result.exit, 2)
  assert.match(JSON.parse(result.stderr).error.message, /could not be written/)
})

test('prints the service\'s own refusal, and leaves no file, whatever the status', async () => {
  for (const [status, code, exit] of [[404, 'not_found', 4], [400, 'params', 5], [502, 'upstream', 8], [429, 'budget', 6], [403, 'forbidden', 3]]) {
    const out = join(folder(), 'never')
    const body = JSON.stringify({ error: { code, message: 'the service says so' } })
    const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], { status, body })
    assert.equal(result.exit, exit, code)
    assert.deepEqual(JSON.parse(result.stderr), { error: { code, message: 'the service says so' } })
    assert.equal(result.stdout, '')
    assert.equal(existsSync(out), false)
  }
})

test('is a cli_bad_response, never a file, for an error page, for JSON where a file belongs, and for no body', async () => {
  for (const [answer, message] of [
    [{ status: 502, headers: { 'Content-Type': 'text/html' }, body: '<html>bad gateway</html>' }, /not its error shape/],
    [{ status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"ok":true}' }, /JSON where a file was expected/],
    [{ status: 204, headers: { 'Content-Type': 'image/png' }, body: '' }, /no file/],
  ]) {
    const out = join(folder(), 'never')
    const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], answer)
    assert.equal(result.exit, 7)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_bad_response')
    assert.match(JSON.parse(result.stderr).error.message, message)
    assert.equal(existsSync(out), false)
    assert.equal(result.stdout.includes('bad gateway'), false)
  }
})

test('leaves nothing at --out when the service aborts the stream, as it does for a file that failed its integrity check', async () => {
  const dir = folder()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4' })
    res.write(Buffer.alloc(50_000))
    setTimeout(() => res.destroy(), 20)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}`
    const out = join(dir, 'clip.mp4')
    const result = await runCli(run, ['media', 'get', '--message', 'msg_abc', '--out', out], { env: { WA_URL: url, WA_TOKEN: TOKEN } })
    assert.equal(result.exit, 7)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_network')
    assert.equal(result.stdout, '')
    assert.deepEqual(readdirSync(dir), []) // no file, no temporary file
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('gives up with cli_timeout when the file does not come, and leaves nothing', async () => {
  const dir = folder()
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4' })
    res.write(Buffer.alloc(10))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const keepAlive = setInterval(() => {}, 100) // AbortSignal.timeout does not keep the loop alive
  try {
    const out = join(dir, 'slow.mp4')
    const result = await runCli(run, ['media', 'get', '--message', 'msg_abc', '--out', out, '--timeout', '0.3'], { env: { WA_URL: `http://127.0.0.1:${server.address().port}`, WA_TOKEN: TOKEN } })
    assert.equal(result.exit, 7)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_timeout')
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    clearInterval(keepAlive)
    server.closeAllConnections()
    server.close()
  }
})

test('says no mime type it did not make: a type that is not a plain one is left out', async () => {
  const out = join(folder(), 'odd.bin')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], { headers: { 'Content-Type': 'text/html; x=<script>' }, body: 'abc' })
  assert.deepEqual(JSON.parse(result.stdout), { saved: true, file: out, bytes: 3 })
})

test('has its help say where the file goes and what is printed', async () => {
  const result = await runCli(run, ['media', 'get', '--help'])
  assert.equal(result.exit, 0)
  assert.match(result.stdout, /--out <text>\s+\(required\)/)
  assert.match(result.stdout, /--overwrite \| --no-overwrite/)
  assert.match(result.stdout, /Answer: a file\. It is written to --out, whole or not at all/)
  assert.match(result.stdout, /Calls: GET \/v1\/accounts\/<account>\/messages\/:message\/media/)
})

test('saves a file whose SHA-256 is the one the service says the sender stated', async () => {
  const out = join(folder(), 'checked.jpg')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], CHECKED)
  assert.equal(result.exit, 0)
  assert.deepEqual(readFileSync(out), BYTES)
})

test('saves nothing, and leaves no temporary file, when the bytes are not the ones the sender stated: cli_integrity, exit 7', async () => {
  const dir = folder()
  const out = join(dir, 'wrong.jpg')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out, '--overwrite'], { headers: { ...FILE.headers, 'Wa-Sha256': Buffer.alloc(32, 7).toString('base64') }, body: BYTES })
  assert.equal(result.exit, 7)
  assert.equal(JSON.parse(result.stderr).error.code, 'cli_integrity')
  assert.equal(result.stdout, '')
  assert.deepEqual(readdirSync(dir), [])
})

test('does not check against a hash header that is not a SHA-256, which the service never sends', async () => {
  const out = join(folder(), 'odd.jpg')
  const result = await download(['media', 'get', '--message', 'msg_abc', '--out', out], { headers: { ...FILE.headers, 'Wa-Sha256': 'not a hash' }, body: BYTES })
  assert.equal(result.exit, 0)
  assert.deepEqual(readFileSync(out), BYTES)
})

test('says the file could not be written, not that the service could not be reached, when the disk refuses a write', async () => {
  const dir = folder()
  const open = fsPromises.open
  mock.method(fsPromises, 'open', async (...args) => {
    const handle = await open(...args)
    handle.write = async () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }) }
    return handle
  })
  syncBuiltinESMExports()
  try {
    const result = await download(['media', 'get', '--message', 'msg_abc', '--out', join(dir, 'full.bin')], FILE)
    assert.equal(result.exit, 2)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_usage')
    assert.match(JSON.parse(result.stderr).error.message, /could not be written.*the disk has room/)
    assert.equal(result.stderr.includes('ENOSPC'), false)
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    mock.restoreAll()
    syncBuiltinESMExports()
  }
})
