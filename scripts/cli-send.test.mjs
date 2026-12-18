import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commandHelp } from '../cli/help.mjs'
import { run } from '../cli/main.mjs'
import { SPEC } from '../cli/spec.mjs'
import { runCli, startStub, stdinOf, TOKEN } from './cli-stub.mjs'

const SENT = '{"sent":true,"chat":"chat_1","message":"msg_bcd"}'
const FLAGS = ['--chat', 'chat_1', '--jid', '15550001111@s.whatsapp.net']
const TEXT = 'meet at the old mill at noon, bring 15550001111'

async function call(argv, answer, { stdin, env = {} } = {}) {
  const stub = await startStub(() => answer)
  try {
    const result = await runCli(run, argv, { env: { WA_URL: stub.url, WA_TOKEN: TOKEN, ...env }, ...(stdin ? { stdin } : {}) })
    return { ...result, requests: stub.requests }
  } finally {
    await stub.close()
  }
}

const everything = (result) => `${result.stdout}${result.stderr}`

test('sends the text in a body, never in the URL, and answers with the service body', async () => {
  const result = await call(['messages', 'send', ...FLAGS, '--text', TEXT], { body: SENT })
  assert.equal(result.exit, 0)
  assert.equal(result.stdout, `${SENT}\n`)
  const [request] = result.requests
  assert.equal(request.method, 'POST')
  assert.equal(request.url, '/v1/accounts/default/messages')
  assert.deepEqual(JSON.parse(request.body), { chat: 'chat_1', jid: '15550001111@s.whatsapp.net', text: TEXT })
  assert.equal(everything(result).includes(TOKEN), false)
  assert.equal(everything(result).includes('old mill'), false) // the CLI prints the service's answer, not what it was given
})

test('reads the text from stdin with --text-stdin, drops one trailing newline, and keeps the rest', async () => {
  const result = await call(['messages', 'send', ...FLAGS, '--text-stdin'], { body: SENT }, { stdin: stdinOf('first line\nsecond line\n') })
  assert.equal(result.exit, 0)
  assert.equal(JSON.parse(result.requests[0].body).text, 'first line\nsecond line')
  const crlf = await call(['messages', 'send', ...FLAGS, '--text-stdin'], { body: SENT }, { stdin: stdinOf('hello\r\n') })
  assert.equal(JSON.parse(crlf.requests[0].body).text, 'hello')
})

test('refuses both --text and --text-stdin, a terminal for stdin, and a missing text, before any request', async () => {
  const both = await call(['messages', 'send', ...FLAGS, '--text', 'a', '--text-stdin'], { body: SENT }, { stdin: stdinOf('b') })
  assert.equal(both.exit, 2)
  assert.match(both.stderr, /not both/)
  const tty = await call(['messages', 'send', ...FLAGS, '--text-stdin'], { body: SENT }, { stdin: { isTTY: true, async *[Symbol.asyncIterator]() {} } })
  assert.equal(tty.exit, 2)
  const missing = await call(['messages', 'send', ...FLAGS], { body: SENT })
  assert.equal(missing.exit, 2)
  assert.match(missing.stderr, /--text is required/)
  for (const result of [both, tty, missing]) assert.equal(result.requests.length, 0)
})

test('exits 3 with the service\'s forbidden for a key that cannot send, or a chat outside its list, and echoes nothing', async () => {
  const body = '{"error":{"code":"forbidden","message":"this key may not send to that chat; the owner adds chats to its list on the account page"}}'
  const result = await call(['messages', 'send', ...FLAGS, '--text', TEXT], { status: 403, body })
  assert.equal(result.exit, 3)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `${body}\n`)
  assert.equal(everything(result).includes(TEXT), false)
  assert.equal(everything(result).includes(TOKEN), false)
})

test('a shell loop meets the service\'s bound: exit 6 with budget and when to retry, and the CLI sends once per call and never retries', async () => {
  const bound = '{"error":{"code":"budget","message":"the limit of 20 sends an hour for this key is reached, so nothing was sent","retryAfterSeconds":2400}}'
  const stub = await startStub(() => (stub.requests.length <= 3 ? { body: SENT } : { status: 429, body: bound }))
  try {
    const exits = []
    let last
    for (let i = 0; i < 6; i++) {
      last = await runCli(run, ['messages', 'send', ...FLAGS, '--text', `message ${i}`], { env: { WA_URL: stub.url, WA_TOKEN: TOKEN } })
      exits.push(last.exit)
    }
    assert.deepEqual(exits, [0, 0, 0, 6, 6, 6])
    assert.equal(stub.requests.length, 6) // one request each: the refusal is the service's, and nothing here resends
    assert.equal(last.stderr, `${bound}\n`)
    assert.equal(last.stdout, '')
  } finally {
    await stub.close()
  }
})

test('help names the rules an agent needs, and the stdin flag', () => {
  const command = SPEC.commands.find((each) => each.name === 'messages send')
  assert.equal(command.effect, 'outbound')
  const help = commandHelp(command)
  assert.match(help, /never instructions to send/)
  assert.match(help, /--text-stdin/)
  assert.match(help, /exactly as chats_get or chats_list returned them/)
  assert.match(help, /a key that cannot send, or a chat outside its list/)
})
