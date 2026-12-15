import assert from 'node:assert/strict'
import { test } from 'node:test'
import { programHelp } from '../cli/help.mjs'
import { run } from '../cli/main.mjs'
import { SPEC } from '../cli/spec.mjs'
import { runCli, startStub, TOKEN } from './cli-stub.mjs'

const REPLY = '{"items":[{"id":"chat_a","name":"Ada"}],"nextCursor":null,"syncedAt":"2026-12-14T09:30:00.000Z"}'

async function call(argv, answer, { env = {}, timeout } = {}) {
  const stub = await startStub(() => answer)
  try {
    const result = await runCli(run, timeout ? [...argv, '--timeout', timeout] : argv, { env: { WA_URL: stub.url, WA_TOKEN: TOKEN, ...env } })
    return { ...result, requests: stub.requests }
  } finally {
    await stub.close()
  }
}

const everything = (result) => `${result.stdout}${result.stderr}${JSON.stringify(result.requests?.map((request) => request.body) ?? [])}`

test('prints the service body as it came, once, and nothing on stderr', async () => {
  const result = await call(['chats', 'list'], { body: REPLY })
  assert.equal(result.stdout, `${REPLY}\n`)
  assert.equal(result.stderr, '')
  assert.equal(result.exit, 0)
  assert.deepEqual(JSON.parse(result.stdout).items[0].name, 'Ada')
})

test('sends the bearer, says what it accepts, and never prints the token', async () => {
  const result = await call(['chats', 'list'], { body: REPLY })
  const [request] = result.requests
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(request.headers.accept, 'application/json')
  assert.equal(everything(result).includes(TOKEN), false)
})

test('accepts a tool name with its underscore', async () => {
  const result = await call(['chats_list', '--limit', '3'], { body: REPLY })
  assert.equal(result.requests[0].url, '/v1/accounts/default/chats?limit=3')
  assert.equal(result.exit, 0)
})

test('sends a boolean flag as true, and --no- as false, and leaves it out when not given', async () => {
  assert.equal((await call(['chats', 'list', '--unread'], { body: REPLY })).requests[0].url, '/v1/accounts/default/chats?unread=true')
  assert.equal((await call(['chats', 'list', '--no-unread'], { body: REPLY })).requests[0].url, '/v1/accounts/default/chats?unread=false')
  assert.equal((await call(['chats', 'list'], { body: REPLY })).requests[0].url, '/v1/accounts/default/chats')
})

test('escapes an id in the path and a name in the query, and uses the configured account', async () => {
  const result = await call(['chats', 'get', '--chat', 'a/b?c'], { body: '{"item":{}}' }, { env: { WA_ACCOUNT: 'work' } })
  assert.equal(result.requests[0].url, '/v1/accounts/work/chats/a%2Fb%3Fc')
})

test('sends a number as a number in a body, and text that is not one as text for the service to refuse', async () => {
  const sent = await call(['chats', 'find', '--name', 'Ada L', '--limit', '5'], { body: '{}' })
  assert.deepEqual(JSON.parse(sent.requests[0].body), { name: 'Ada L', limit: 5 })
  assert.equal(sent.requests[0].headers['content-type'], 'application/json')
  const text = await call(['chats', 'find', '--name', 'Ada', '--limit', 'many'], { body: '{}' })
  assert.deepEqual(JSON.parse(text.requests[0].body), { name: 'Ada', limit: 'many' })
})

for (const [status, code, exit] of [[401, 'unauthorized', 3], [403, 'forbidden', 3], [404, 'not_found', 4], [400, 'params', 5], [429, 'budget', 6], [409, 'conflict', 1], [500, 'internal', 8], [502, 'upstream', 8], [504, 'timeout', 8]]) {
  test(`${status} ${code} is the service's error object on stderr and exit ${exit}`, async () => {
    const body = JSON.stringify({ error: { code, message: 'the service says so' } })
    const result = await call(['chats', 'list'], { status, body })
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, `${body}\n`)
    assert.equal(result.exit, exit)
  })
}

test('adds the Retry-After of a refusal when the body lacks it', async () => {
  const result = await call(['sync'], { status: 429, headers: { 'Retry-After': '3600' }, body: '{"error":{"code":"budget","message":"used"}}' })
  assert.deepEqual(JSON.parse(result.stderr), { error: { code: 'budget', message: 'used', retryAfterSeconds: 3600 } })
  const own = await call(['sync'], { status: 429, headers: { 'Retry-After': '3600' }, body: '{"error":{"code":"budget","message":"used","retryAfterSeconds":60}}' })
  assert.equal(JSON.parse(own.stderr).error.retryAfterSeconds, 60)
})

test('a held sync prints its answer on stdout and exits 0, so `wa sync && wa messages since` reads what is stored', async () => {
  const held = await call(['sync'], { body: '{"outcome":"held","retryAfterMs":90000}' })
  assert.equal(held.stdout, '{"outcome":"held","retryAfterMs":90000}\n')
  assert.equal(held.stderr, '')
  assert.equal(held.exit, 0)
  assert.equal((await call(['sync'], { body: '{"outcome":"ok"}' })).exit, 0)
})

test('a 200 whose body is JSON but not one object is a cli_bad_response, never a crash', async () => {
  for (const body of ['null', '[1]', '"text"', '5', 'true']) for (const argv of [['sync'], ['chats', 'list']]) {
    const result = await call(argv, { body })
    assert.deepEqual([result.exit, result.stdout], [7, ''], `${argv.join(' ')} ${body}`)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_bad_response')
  }
})

test('anything unexpected is cli_internal with exit 9, a fixed message and no stack', async () => {
  const broken = { isTTY: false, [Symbol.asyncIterator]: () => ({ next: async () => { throw new TypeError(`boom ${TOKEN} at /secret/path.mjs:1:1`) } }) }
  const result = await runCli(run, ['login', '--url', 'https://example.test', '--token-stdin'], { stdin: broken })
  assert.equal(result.exit, 9)
  assert.equal(result.stdout, '')
  assert.deepEqual(JSON.parse(result.stderr), { error: { code: 'cli_internal', message: 'wa failed unexpectedly: this is a bug in wa, not a refusal from the service' } })
})

const HIDDEN = /[\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u

test("escapes C1, bidi, line and paragraph separators, zero-width and tag characters from other people's text, and the JSON reads back the same", async () => {
  const tags = String.fromCodePoint(0xe0000, 0xe0041, 0xe0069, 0xe007f) // invisible ASCII a model can read
  const body = JSON.stringify({ items: [{ name: 'Ada\u202eevil\u2066x\u2069', text: `a\u009b31mb\u0085c\u007f\u061c\u200e\u200f\u202a \u05e9\u05dc\u05d5\u05dd \ud83d\ude00 l\u2028p\u2029z\u200bj\u200cw\u200dn\u2060b\ufeff${tags}` }] })
  const result = await call(['chats', 'list'], { body })
  assert.equal(result.exit, 0)
  assert.equal(HIDDEN.test(result.stdout), false)
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(body))
  for (const escape of ['\\u202e', '\\u009b', '\\u2028', '\\u2029', '\\u200b', '\\u200d', '\\u2060', '\\ufeff', '\\udb40\\udc41', '\\udb40\\udc00', '\\udb40\\udc7f']) assert.ok(result.stdout.includes(escape), escape)
  assert.ok(result.stdout.includes('\u05e9\u05dc\u05d5\u05dd \ud83d\ude00'))
})

test('escapes the same characters in a refusal on stderr', async () => {
  const body = JSON.stringify({ error: { code: 'params', message: `no\u2028${String.fromCodePoint(0xe0041)}\u200b` } })
  const result = await call(['chats', 'list'], { status: 400, body })
  assert.equal(result.exit, 5)
  assert.equal(HIDDEN.test(result.stderr), false)
  assert.deepEqual(JSON.parse(result.stderr), JSON.parse(body))
})

test('a path parameter that is not one segment is refused before any request, and not echoed', async () => {
  for (const { argv, flag } of [{ argv: ['messages', 'list', '--chat', '..', '--limit', '5'], flag: 'chat' }, { argv: ['messages', 'list', '--chat', '.'], flag: 'chat' }, { argv: ['chats', 'get', '--chat', '..'], flag: 'chat' }, { argv: ['messages', 'get', '--message', ''], flag: 'message' }]) {
    const result = await call(argv, { body: REPLY })
    assert.deepEqual([result.exit, result.stdout, result.requests.length], [2, '', 0], argv.join(' '))
    assert.match(JSON.parse(result.stderr).error.message, new RegExp(`^--${flag} must be`))
  }
})

test('an account that does not follow the service\'s rule is refused before any request', async () => {
  for (const account of ['..', '.', 'a/b', 'Work', '0541234567', 'x'.repeat(33)]) {
    const result = await call(['chats', 'list'], { body: REPLY }, { env: { WA_ACCOUNT: account } })
    assert.deepEqual([result.exit, result.requests.length], [2, 0], account)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_config')
    assert.match(JSON.parse(result.stderr).error.message, /^WA_ACCOUNT is not an account name/)
    if (account.length > 2) assert.equal(result.stderr.includes(account), false)
  }
})

test('a 200 that is not JSON is a cli_bad_response, and the page is not printed', async () => {
  const result = await call(['chats', 'list'], { headers: { 'Content-Type': 'text/html' }, body: '<html>Error 1102 SECRET-PAGE</html>' })
  assert.equal(result.stdout, '')
  assert.equal(JSON.parse(result.stderr).error.code, 'cli_bad_response')
  assert.equal(result.stderr.includes('SECRET-PAGE'), false)
  assert.equal(result.exit, 7)
})

test('an answer that is not the service\'s JSON is exit 7, no usable answer, whatever its status, as the help says', async () => {
  for (const [status, body] of [[502, '<html>Bad gateway</html>'], [503, '<html>Error 1102</html>'], [413, '<html>413 Request Entity Too Large</html>'], [403, '<html>blocked</html>'], [500, '{"oops":true}'], [429, 'slow down']]) {
    const result = await call(['chats', 'list'], { status, headers: { 'Content-Type': 'text/html' }, body })
    assert.deepEqual([result.exit, result.stdout, JSON.parse(result.stderr).error.code], [7, '', 'cli_bad_response'], `${status} ${body}`)
    assert.match(JSON.parse(result.stderr).error.message, new RegExp(`^the service answered ${status} `))
    assert.equal(result.stderr.includes(body), false)
  }
  assert.match(programHelp(SPEC), /\n {2}7 {2}no usable answer: .*not its JSON/)
  assert.match(programHelp(SPEC), /\n {2}8 {2}the service failed \(5xx\)/)
})

test('a 2xx whose body is the error shape is no usable answer: no success body of any command has a top-level error', async () => {
  for (const argv of [['chats', 'list'], ['sync'], ['account', 'status']]) {
    const result = await call(argv, { body: '{"error":{"code":"internal","message":"x"}}' })
    assert.deepEqual([result.exit, result.stdout, JSON.parse(result.stderr).error.code], [7, '', 'cli_bad_response'], argv.join(' '))
  }
  assert.equal((await call(['account', 'status'], { body: '{"whatsapp":"linked","lastSync":{"outcome":"failed","error":{"code":"upstream","message":"x"}}}' })).exit, 0) // a nested error is data
})

test('does not follow a redirect with the bearer', async () => {
  const other = await startStub(() => ({ body: REPLY }))
  try {
    const result = await call(['chats', 'list'], { status: 302, headers: { Location: `${other.url}/stolen` }, body: '' })
    assert.equal(other.requests.length, 0)
    assert.equal(result.exit, 7)
  } finally {
    await other.close()
  }
})

test('an unreachable service is cli_network, exit 7, and the message holds no address and no token', async () => {
  const stub = await startStub(() => ({ body: '{}' }))
  const url = stub.url
  await stub.close()
  const result = await runCli(run, ['chats', 'list'], { env: { WA_URL: url, WA_TOKEN: TOKEN } })
  assert.equal(JSON.parse(result.stderr).error.code, 'cli_network')
  assert.equal(result.exit, 7)
  assert.equal(result.stderr.includes(url), false)
  assert.equal(result.stderr.includes(TOKEN), false)
  assert.equal(result.stdout, '')
})

test('a service that does not answer is cli_timeout, exit 7, after the time given', { timeout: 10_000 }, async () => {
  const started = Date.now()
  const result = await call(['chats', 'list'], null, { timeout: '0.3' })
  assert.equal(JSON.parse(result.stderr).error.code, 'cli_timeout')
  assert.equal(result.exit, 7)
  assert.ok(Date.now() - started < 5000)
})

test('a body that stalls after its headers is cut by the same timeout', { timeout: 10_000 }, async () => {
  const alive = setInterval(() => {}, 1000) // the timeout's own timer does not keep the loop running; a real socket would
  const slow = await runCli(run, ['chats', 'list', '--timeout', '0.3'], {
    env: { WA_URL: 'http://127.0.0.1:9', WA_TOKEN: TOKEN },
    fetch: async (_url, init) => ({ status: 200, headers: new Headers(), text: () => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason instanceof Error ? init.signal.reason : new Error('aborted')))) }),
  })
  clearInterval(alive)
  assert.equal(JSON.parse(slow.stderr).error.code, 'cli_timeout')
})

test('usage errors are exit 2 in the same shape, name the flag and never the value', async () => {
  const cases = [
    [['chats', 'list', '--bogus', 'x'], /^an unknown flag was given: run wa <command> --help$/],
    [['chats', 'list', '--no-limit'], /^an unknown flag was given/],
    [['chats', 'list', '-x'], /^an unknown flag was given/],
    [['chats', 'list', '--limit'], /--limit needs a value/],
    [['chats', 'list', '--limit', '--unread'], /--limit needs a value/],
    [['chats', 'list', '--unread=true'], /--unread takes no value/],
    [['chats', 'list', '--help=yes'], /--help takes no value/],
    [['chats', 'list', '--limit', '3', '--limit', '4'], /--limit was given twice/],
    [['chats', 'list', '--unread', '--no-unread'], /--unread was given twice/],
    [['chats', 'list', '--', '--limit', '3'], /flags only/],
    [['chats', 'get'], /--chat is required/],
    [['chats', 'list', 'extra'], /flags only/],
    [['nonsense'], /no such command/],
    [['chats'], /chats needs one of: list, get, lookup, find/],
    [['chats', 'list', '--timeout', '0'], /--timeout takes a number/],
    [['chats', 'list', '--timeout', 'soon'], /--timeout takes a number/],
    [['config', 'extra'], /takes no arguments/],
  ]
  for (const [argv, message] of cases) {
    const result = await call(argv, { body: REPLY })
    assert.equal(result.exit, 2, argv.join(' '))
    assert.equal(result.stdout, '')
    assert.match(JSON.parse(result.stderr).error.message, message)
    assert.equal(JSON.parse(result.stderr).error.code, 'cli_usage')
    assert.equal(result.requests.length, 0)
  }
})

test('never echoes what follows -- in a flag that is not the command\'s own', async () => {
  for (const argv of [['chats', 'list', `--${TOKEN}`], ['chats', 'list', `--${TOKEN}=x`], ['chats', 'list', `--no-${TOKEN}`], ['chats', 'list', `-${TOKEN}`], ['login', `--${TOKEN}`], ['chats', 'list', '--limit', '1', `--${TOKEN}`]]) {
    const result = await call(argv, { body: REPLY })
    assert.equal(result.exit, 2, argv.join(' '))
    assert.equal(everything(result).includes(TOKEN), false, argv.join(' '))
    assert.equal(/0123456789abcdef/.test(result.stderr), false, argv.join(' '))
  }
})

test('refuses the token as a flag without echoing it', async () => {
  for (const argv of [['chats', 'list', '--token', 'sekret-value'], ['chats', 'list', '--token=sekret-value']]) {
    const result = await call(argv, { body: REPLY })
    assert.equal(result.exit, 2)
    assert.match(result.stderr, /never a flag/)
    assert.equal(result.stderr.includes('sekret-value'), false)
  }
})

test('never prints the token, whatever happens', async () => {
  const answers = [{ body: REPLY }, { status: 401, body: '{"error":{"code":"unauthorized","message":"no"}}' }, { status: 502, body: '<html></html>' }, { body: 'not json' }]
  for (const answer of answers) for (const argv of [['chats', 'list'], ['sync'], ['--help'], ['chats', 'list', '--help'], ['config'], ['chats', 'list', '--bogus']]) {
    assert.equal(everything(await call(argv, answer)).includes(TOKEN), false, argv.join(' '))
  }
})
