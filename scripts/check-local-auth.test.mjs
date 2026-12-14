import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { argsFor, CASES, envFileFor, mismatches } from './check-local-auth.mjs'

const tokens = { api: 'api-value', agent: 'agent-value' }
const named = (name) => CASES.find((each) => each.name.startsWith(name))

test('gives AGENT_TOKEN on the command line, where wrangler keeps it, and the API token in the secrets file', () => {
  const args = argsFor(named('AGENT_TOKEN given with --var'), { port: 9000, envFile: 'f', persistTo: 'p', tokens })
  assert.deepEqual(args.slice(args.indexOf('--var')), ['--var', 'AGENT_TOKEN:agent-value'])
  assert.equal(envFileFor(named('AGENT_TOKEN given with --var'), tokens), 'API_TOKEN=api-value\n')
  assert.ok(args.includes('--local'))
})

test('puts AGENT_TOKEN in the secrets file for the case that proves wrangler drops it', () => {
  const dropped = named('AGENT_TOKEN in the secrets file')
  assert.equal(envFileFor(dropped, tokens), 'API_TOKEN=api-value\nAGENT_TOKEN=agent-value\n')
  assert.equal(argsFor(dropped, { port: 9000, envFile: 'f', persistTo: 'p', tokens }).includes('--var'), false)
  assert.equal(dropped.expect.mode, 'shared')
})

test('sets AGENT_TOKEN to the API token for the misconfigured case', () => {
  const args = argsFor(named('AGENT_TOKEN equal to API_TOKEN'), { port: 9000, envFile: 'f', persistTo: 'p', tokens })
  assert.equal(args.at(-1), 'AGENT_TOKEN:api-value')
})

test('names every difference, and none when the runtime agrees', () => {
  const expected = { mode: 'split', api: 401 }
  assert.deepEqual(mismatches(expected, { mode: 'split', api: 401 }), [])
  assert.deepEqual(mismatches(expected, { mode: 'shared', api: 200 }), ['mode: expected split, got shared', 'api: expected 401, got 200'])
})

test('covers each way the owner can set the secret', () => {
  assert.deepEqual(CASES.map(({ expect }) => expect.mode), ['shared', 'shared', 'split', 'misconfigured'])
})

test('stops the process groups it started and removes their secrets on Ctrl-C', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'check-local-auth-test-'))
  const driver = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startGroup, stopOnSignals } from ${JSON.stringify(new URL('./check-local-auth.mjs', import.meta.url).href)}
    stopOnSignals()
    const child = startGroup('sh', ['-c', 'sleep 30 & wait'], ${JSON.stringify(scratch)})
    console.log(child.pid)
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  const [line] = await once(driver.stdout, 'data')
  const group = Number(String(line).trim())
  assert.ok(alive(group))
  driver.kill('SIGINT')
  const [code] = await once(driver, 'exit')
  assert.equal(code, 130)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(alive(group), false)
  assert.equal(existsSync(scratch), false)
})

function alive(group) {
  try {
    process.kill(-group, 0)
    return true
  } catch {
    return false
  }
}
