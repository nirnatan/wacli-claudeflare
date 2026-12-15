import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from '../cli/main.mjs'
import { runCli, startStub, stdinOf, TOKEN } from './cli-stub.mjs'

const scratch = () => mkdtempSync(join(tmpdir(), 'wa-cli-config-'))

function configFile(dir, content, mode = 0o600) {
  const path = join(dir, 'wa-cli', 'config.json')
  mkdirSync(join(dir, 'wa-cli'), { recursive: true })
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  chmodSync(path, mode)
  return path
}

async function withStub(fn) {
  const stub = await startStub(() => ({ body: '{"items":[]}' }))
  try {
    return await fn(stub)
  } finally {
    await stub.close()
  }
}

const message = (result) => JSON.parse(result.stderr).error.message

test('reads the URL, account and token from the file, and the environment wins', async () => {
  await withStub(async (stub) => {
    const dir = scratch()
    configFile(dir, { url: stub.url, account: 'filed', token: TOKEN })
    const fromFile = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir } })
    assert.equal(fromFile.exit, 0)
    assert.equal(stub.requests[0].url, '/v1/accounts/filed/chats')
    assert.equal(stub.requests[0].headers.authorization, `Bearer ${TOKEN}`)
    const overridden = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir, WA_ACCOUNT: 'env', WA_TOKEN: 'env-token' } })
    assert.equal(overridden.exit, 0)
    assert.equal(stub.requests[1].url, '/v1/accounts/env/chats')
    assert.equal(stub.requests[1].headers.authorization, 'Bearer env-token')
  })
})

test('falls back to ~/.config when XDG_CONFIG_HOME is unset', async () => {
  await withStub(async (stub) => {
    const home = scratch()
    configFile(join(home, '.config'), { url: stub.url, token: TOKEN })
    const result = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: '', HOME: home } })
    assert.equal(result.exit, 0)
    assert.equal(stub.requests[0].url, '/v1/accounts/default/chats')
  })
})

for (const mode of [0o644, 0o640, 0o604, 0o666]) {
  test(`refuses a config file with mode ${mode.toString(8)}, and names the file, never the token`, async () => {
    const dir = scratch()
    const path = configFile(dir, { url: 'https://example.test', token: TOKEN }, mode)
    const result = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir } })
    assert.equal(result.exit, 2)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_config')
    assert.match(message(result), /can be read by other users/)
    assert.ok(message(result).includes(path))
    assert.equal(result.stderr.includes(TOKEN), false)
  })
}

test('does not open the file when the environment has the URL and the token', async () => {
  await withStub(async (stub) => {
    const dir = scratch()
    configFile(dir, 'not json', 0o666)
    const result = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir, WA_URL: stub.url, WA_TOKEN: TOKEN } })
    assert.equal(result.exit, 0)
  })
})

test('says what is missing, and where it looks', async () => {
  const dir = scratch()
  const noUrl = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir, WA_TOKEN: TOKEN } })
  assert.equal(noUrl.exit, 2)
  assert.match(message(noUrl), /no base URL: set WA_URL/)
  const noToken = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir, WA_URL: 'https://example.test' } })
  assert.match(message(noToken), /no token: set WA_TOKEN/)
  assert.ok(message(noToken).includes(join(dir, 'wa-cli', 'config.json')))
})

test('refuses a file that is not a JSON object', async () => {
  for (const content of ['{nope', '[1]', 'null']) {
    const dir = scratch()
    configFile(dir, content)
    const result = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir } })
    assert.equal(result.exit, 2, content)
    assert.match(message(result), /is not JSON|must hold one JSON object/)
  }
})

test('sends the bearer only over https, or http to this machine, and never with a password in the URL', async () => {
  const cases = [['http://example.test', /must be https/], ['ftp://example.test', /must be https/], ['https://user:pw@example.test', /user name or password/], ['not a url', /not a URL/], ['https://example.test/?x=1', /origin only/], ['https://example.test/#x', /origin only/], ['https://example.test/prefix', /origin only/], ['https://example.test/v1/accounts/other/', /origin only/]]
  for (const [url, pattern] of cases) {
    const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: url, WA_TOKEN: TOKEN } })
    assert.equal(result.exit, 2, url)
    assert.match(message(result), pattern)
    assert.equal(result.stderr.includes('pw@'), false)
  }
  for (const url of ['http://localhost:1', 'http://127.0.0.1:1', 'http://[::1]:1']) {
    const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: url, WA_TOKEN: TOKEN } })
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_network', url) // past the check, then refused by nothing listening
  }
})

test('refuses a host a shell would read as more than a name, since the stale notice writes the origin into a curl line', async () => {
  for (const host of ['wa.example.test$(id)', 'a;b.test', 'a&b.test', 'a`id`.test', 'a"b.test', 'a{b,c}.test', 'a*.test', "a'b.test", 'a!b.test']) {
    const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: `https://${host}`, WA_TOKEN: TOKEN } })
    assert.equal(result.exit, 2, host)
    assert.match(message(result), /host name/)
    assert.equal(result.stderr.includes(host), false)
  }
  for (const url of ['https://xn--caf-dma.test:1', 'https://[::2]:1', 'https://1.2.3.4:1']) {
    const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: url, WA_TOKEN: TOKEN }, fetch: async () => { throw new Error('offline') } })
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_network', url) // past the check
  }
})

test('refuses a base URL with a path, a query or a fragment in the file too', async () => {
  const dir = scratch()
  configFile(dir, { url: 'https://example.test/?x=1', token: TOKEN })
  const result = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir } })
  assert.equal(result.exit, 2)
  assert.match(message(result), /origin only/)
})

test('a base URL with a trailing slash or an empty query is its origin', async () => {
  await withStub(async (stub) => {
    for (const url of [`${stub.url}/`, `${stub.url}/?`, `${stub.url}/#`]) {
      const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: url, WA_TOKEN: TOKEN } })
      assert.equal(result.exit, 0, url)
    }
    assert.deepEqual(stub.requests.map((request) => request.url), Array(3).fill('/v1/accounts/default/chats'))
  })
})

test('refuses a relative XDG_CONFIG_HOME, which would put the token under the working directory', async () => {
  for (const argv of [['chats', 'list'], ['login', '--url', 'https://example.test', '--token-stdin'], ['config']]) {
    const result = await runCli(run, argv, { env: { XDG_CONFIG_HOME: 'relative/dir' }, stdin: stdinOf(TOKEN) })
    assert.equal(result.exit, 2, argv.join(' '))
    assert.match(message(result), /XDG_CONFIG_HOME must be an absolute path/)
  }
  assert.equal(existsSync('relative'), false)
})

test('login does not follow a symlink planted at the old temporary name', async () => {
  const dir = scratch()
  mkdirSync(join(dir, 'wa-cli'), { mode: 0o700 })
  const victim = join(scratch(), 'victim')
  writeFileSync(victim, 'untouched')
  const planted = join(dir, 'wa-cli', `config.json.${process.pid}.tmp`)
  symlinkSync(victim, planted)
  const result = await runCli(run, ['login', '--url', 'https://example.test', '--token-stdin'], { env: { XDG_CONFIG_HOME: dir }, stdin: stdinOf(TOKEN) })
  assert.equal(result.exit, 0)
  assert.equal(readFileSync(victim, 'utf8'), 'untouched')
  assert.deepEqual(readdirSync(join(dir, 'wa-cli')).sort(), ['config.json', `config.json.${process.pid}.tmp`])
})

for (const mode of [0o770, 0o777, 0o1777, 0o720]) {
  test(`login refuses a config directory with mode ${mode.toString(8)}, which others can write to, and writes nothing`, async () => {
    const dir = scratch()
    mkdirSync(join(dir, 'wa-cli'))
    chmodSync(join(dir, 'wa-cli'), mode)
    const result = await runCli(run, ['login', '--url', 'https://example.test', '--token-stdin'], { env: { XDG_CONFIG_HOME: dir }, stdin: stdinOf(TOKEN) })
    assert.equal(result.exit, 2)
    assert.match(message(result), /writable by you alone/)
    assert.deepEqual(readdirSync(join(dir, 'wa-cli')), [])
  })
}

test('login that cannot write is cli_config with the platform code, not a crash', async () => {
  const dir = scratch()
  chmodSync(dir, 0o500)
  const result = await runCli(run, ['login', '--url', 'https://example.test', '--token-stdin'], { env: { XDG_CONFIG_HOME: dir }, stdin: stdinOf(TOKEN) })
  chmodSync(dir, 0o700)
  assert.equal(result.exit, 2)
  assert.equal(JSON.parse(result.stderr).error.code, 'cli_config')
  assert.match(message(result), /could not be written \(EACCES\)/)
})

test('login refuses an account name the service would refuse, without echoing it', async () => {
  for (const account of ['..', 'Work', 'a/b', '0541234567']) {
    const dir = scratch()
    const result = await runCli(run, ['login', '--url', 'https://example.test', '--account', account, '--token-stdin'], { env: { XDG_CONFIG_HOME: dir }, stdin: stdinOf(TOKEN) })
    assert.equal(result.exit, 2, account)
    assert.match(message(result), /^--account is not an account name/)
    assert.equal(existsSync(join(dir, 'wa-cli')), false)
  }
})

test('refuses an account name from the file the service would refuse', async () => {
  const dir = scratch()
  configFile(dir, { url: 'https://example.test', account: '..', token: TOKEN })
  const result = await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir } })
  assert.equal(result.exit, 2)
  assert.match(message(result), /^the account in .* is not an account name/)
})

test('refuses a token that is not one header value, without printing it', async () => {
  for (const token of ['has spaced-out', 'two\nlines-here', 'tab\tcell-here']) {
    const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: 'https://example.test', WA_TOKEN: token } })
    assert.equal(result.exit, 2)
    assert.equal(/spaced-out|lines-here|cell-here/.test(result.stderr), false)
    assert.match(message(result), /token is empty or holds a space/)
  }
})

test('login writes the file readable by its owner alone, in a directory of its own, from stdin', async () => {
  const dir = scratch()
  const result = await runCli(run, ['login', '--url', 'https://example.test/', '--account', 'work', '--token-stdin'], { env: { XDG_CONFIG_HOME: dir }, stdin: stdinOf(`${TOKEN}\n`) })
  const path = join(dir, 'wa-cli', 'config.json')
  assert.equal(result.exit, 0)
  assert.deepEqual(JSON.parse(result.stdout), { configured: true, file: path })
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'wa-cli')).mode & 0o777, 0o700)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { url: 'https://example.test', account: 'work', token: TOKEN })
  assert.equal(result.stdout.includes(TOKEN), false)
  assert.equal(result.stderr, '')
})

test('login from a token file, and over an old file that others could read', async () => {
  const dir = scratch()
  const old = configFile(dir, { url: 'https://old.test', token: 'old-token' }, 0o644)
  const tokenFile = join(scratch(), 'token')
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
  const result = await runCli(run, ['login', '--url', 'https://example.test', '--token-file', tokenFile], { env: { XDG_CONFIG_HOME: dir } })
  assert.equal(result.exit, 0)
  assert.equal(statSync(old).mode & 0o777, 0o600)
  const config = JSON.parse(readFileSync(old, 'utf8'))
  assert.deepEqual(config, { url: 'https://example.test', account: 'default', token: TOKEN })
  assert.deepEqual(readdirSync(join(dir, 'wa-cli')), ['config.json'])
})

test('login refuses a typed token, a token argument, a missing source, two sources and a bad URL, and writes nothing', async () => {
  const dir = scratch()
  const tty = { isTTY: true, async *[Symbol.asyncIterator]() {} }
  const url = ['--url', 'https://example.test']
  const cases = [
    { argv: ['login', ...url, '--token-stdin'], stdin: tty, pattern: /pipe the token in/ },
    { argv: ['login', ...url, '--token', TOKEN], pattern: /never a flag/ },
    { argv: ['login', ...url], pattern: /exactly one of/ },
    { argv: ['login', ...url, '--token-stdin', '--token-file', 'x'], pattern: /exactly one of/ },
    { argv: ['login', '--token-stdin'], stdin: stdinOf(TOKEN), pattern: /--url is required/ },
    { argv: ['login', 'extra', ...url, '--token-stdin'], pattern: /flags only/ },
    { argv: ['login', '--url', 'http://example.test', '--token-stdin'], stdin: stdinOf(TOKEN), pattern: /must be https/ },
    { argv: ['login', ...url, '--token-stdin'], stdin: stdinOf('  \n'), pattern: /token is empty/ },
    { argv: ['login', ...url, '--token-file', join(dir, 'missing')], pattern: /could not be read/ },
  ]
  for (const { argv, stdin, pattern } of cases) {
    const result = await runCli(run, argv, { env: { XDG_CONFIG_HOME: dir }, ...(stdin ? { stdin } : {}) })
    assert.equal(result.exit, 2, argv.join(' '))
    assert.match(message(result), pattern)
    assert.equal(result.stderr.includes(TOKEN), false)
  }
  assert.equal(existsSync(join(dir, 'wa-cli')), false)
})

test('config says where each setting comes from and never shows the token', async () => {
  const dir = scratch()
  configFile(dir, { url: 'https://filed.test', account: 'filed', token: TOKEN })
  const result = await runCli(run, ['config'], { env: { XDG_CONFIG_HOME: dir, WA_URL: 'https://env.test/' } })
  assert.equal(result.exit, 0)
  const shown = JSON.parse(result.stdout)
  assert.deepEqual(shown, {
    file: join(dir, 'wa-cli', 'config.json'),
    fileState: 'ok',
    url: { from: 'env WA_URL', value: 'https://env.test' },
    account: { from: 'file', value: 'filed' },
    token: { from: 'file' },
  })
  assert.equal(result.stdout.includes(TOKEN), false)
  const bare = JSON.parse((await runCli(run, ['config'], { env: { XDG_CONFIG_HOME: scratch() } })).stdout)
  assert.deepEqual([bare.fileState, bare.url, bare.account, bare.token], ['absent', { from: 'missing', value: null }, { from: 'default', value: 'default' }, { from: 'missing' }])
  const envToken = JSON.parse((await runCli(run, ['config'], { env: { XDG_CONFIG_HOME: scratch(), WA_TOKEN: TOKEN, WA_ACCOUNT: 'x' } })).stdout)
  assert.deepEqual([envToken.token, envToken.account], [{ from: 'env WA_TOKEN' }, { from: 'env WA_ACCOUNT', value: 'x' }])
})

test('config prints only the origin of a URL that passed the checks, and never a credential in one', async () => {
  const shown = (env) => runCli(run, ['config'], { env: { XDG_CONFIG_HOME: scratch(), ...env } }).then((result) => JSON.parse(result.stdout))
  assert.deepEqual((await shown({ WA_URL: 'https://host.test:8443/' })).url, { from: 'env WA_URL', value: 'https://host.test:8443' })
  for (const url of [`https://user:${TOKEN}@host.test`, `https://host.test/?token=${TOKEN}`, `https://host.test/${TOKEN}`, `http://host.test/#${TOKEN}`]) {
    const result = await runCli(run, ['config'], { env: { XDG_CONFIG_HOME: scratch(), WA_URL: url } })
    assert.equal(result.exit, 0)
    assert.equal(result.stdout.includes(TOKEN), false, url)
    const { value, problem } = JSON.parse(result.stdout).url
    assert.equal(value, null)
    assert.equal(typeof problem, 'string')
  }
  const account = (await shown({ WA_ACCOUNT: '..' })).account
  assert.deepEqual([account.value, typeof account.problem], [null, 'string'])
})

test('config reports a file others can read as unusable, and still shows no token', async () => {
  const dir = scratch()
  configFile(dir, { url: 'https://filed.test', token: TOKEN }, 0o644)
  const result = await runCli(run, ['config'], { env: { XDG_CONFIG_HOME: dir } })
  assert.match(JSON.parse(result.stdout).fileState, /^unusable/)
  assert.equal(result.stdout.includes(TOKEN), false)
})

test('skips the permission check on Windows, which has no such mode', async () => {
  await withStub(async (stub) => {
    const dir = scratch()
    configFile(dir, { url: stub.url, token: TOKEN }, 0o666)
    assert.equal((await runCli(run, ['chats', 'list'], { env: { XDG_CONFIG_HOME: dir }, platform: 'win32' })).exit, 0)
  })
})
