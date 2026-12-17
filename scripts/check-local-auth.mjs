// Starts `wrangler dev --local` once per way the owner can set AGENT_TOKEN, with throwaway secrets, and checks what the runtime answers.
// The unit tests hand the env to the code directly; this is the check that wrangler builds the env the code expects. It prints no secret.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIRST_PORT = 8791
const READY_MS = 90_000

/**
 * `file` goes in the secrets file wrangler reads (`--env-file`, as `.dev.vars` is read); `vars` go on the command line (`--var`).
 * A token is named, not given: `api` and `agent` are made fresh for each run.
 * `expect` is the auth mode `GET /v1/version` reports, then the status of a read route for each bearer, and of `/ui` with no session.
 */
export const CASES = [
  { name: 'AGENT_TOKEN unset', file: ['API_TOKEN'], vars: {}, expect: { mode: 'shared', api: 200, agent: 401, none: 401, ui: 200 } },
  { name: 'AGENT_TOKEN in the secrets file, which wrangler drops', file: ['API_TOKEN', 'AGENT_TOKEN'], vars: {}, expect: { mode: 'shared', api: 200, agent: 401, none: 401, ui: 200 } },
  { name: 'AGENT_TOKEN given with --var', file: ['API_TOKEN'], vars: { AGENT_TOKEN: 'agent' }, expect: { mode: 'split', api: 401, agent: 200, none: 401, ui: 200 } },
  { name: 'AGENT_TOKEN equal to API_TOKEN', file: ['API_TOKEN'], vars: { AGENT_TOKEN: 'api' }, expect: { mode: 'misconfigured', api: 500, agent: 401, none: 401, ui: 500 } },
]

/** The command line for one case. Values only ever travel as arguments to wrangler, never to the console. */
export function argsFor(testCase, { port, envFile, persistTo, tokens }) {
  const args = ['wrangler', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(port + 100), '--env-file', envFile, '--persist-to', persistTo, '--show-interactive-dev-session=false']
  for (const [key, token] of Object.entries(testCase.vars)) args.push('--var', `${key}:${tokens[token]}`)
  return args
}

export const envFileFor = (testCase, tokens) => testCase.file.map((key) => `${key}=${key === 'API_TOKEN' ? tokens.api : tokens.agent}`).join('\n') + '\n'

/** What differs between what a case expects and what the runtime answered, one line each; empty when they agree. */
export const mismatches = (expected, observed) =>
  Object.entries(expected)
    .filter(([key, value]) => observed[key] !== value)
    .map(([key, value]) => `${key}: expected ${value}, got ${observed[key]}`)

const running = new Map() // child pid to its scratch directory: what a signal must stop and remove

/** Stops every process group this script started and removes its secrets. A group already gone is skipped. */
export function stopAll() {
  for (const [pid, scratch] of running) {
    try {
      process.kill(-pid, 'SIGTERM') // the group wrangler started, workerd included
    } catch {}
    rmSync(scratch, { recursive: true, force: true })
  }
  running.clear()
}

/** Ctrl-C or a kill would otherwise skip the `finally` that stops a case, and leave wrangler on its ports. */
export function stopOnSignals() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      stopAll()
      process.exit(code)
    })
  }
}

/** Spawns `command` in a process group of its own, which `stopAll` ends; its secrets live in `scratch`. */
export function startGroup(command, args, scratch) {
  const child = spawn(command, args, { cwd: ROOT, detached: true, stdio: 'ignore' })
  if (child.pid !== undefined) running.set(child.pid, scratch)
  return child
}

const freshTokens = () => ({ api: randomBytes(24).toString('hex'), agent: randomBytes(24).toString('hex') })

const get = async (url, token) => {
  const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, redirect: 'manual' })
  await res.arrayBuffer()
  return res
}

async function ready(base, child) {
  const until = Date.now() + READY_MS
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`wrangler exited with ${child.exitCode}`)
    try {
      return await get(`${base}/v1/version`)
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  throw new Error('wrangler dev did not answer in time')
}

async function observe(base, tokens) {
  const version = await fetch(`${base}/v1/version`, { headers: { Authorization: `Bearer ${tokens.api}` } })
  const body = await version.json()
  const read = async (token) => (await get(`${base}/v1/accounts/default/chats`, token)).status
  return { mode: body.auth?.mode, api: await read(tokens.api), agent: await read(tokens.agent), none: await read(null), ui: (await get(`${base}/ui`)).status }
}

async function runCase(testCase, port) {
  const scratch = mkdtempSync(join(tmpdir(), 'check-local-auth-'))
  const tokens = freshTokens()
  const envFile = join(scratch, 'secrets.env')
  writeFileSync(envFile, envFileFor(testCase, tokens), { mode: 0o600 })
  const child = startGroup('pnpm', ['exec', ...argsFor(testCase, { port, envFile, persistTo: join(scratch, 'state'), tokens })], scratch)
  try {
    const base = `http://127.0.0.1:${port}`
    await ready(base, child)
    return await observe(base, tokens)
  } finally {
    stopAll()
  }
}

async function main() {
  stopOnSignals()
  let failed = 0
  for (const [index, testCase] of CASES.entries()) {
    const observed = await runCase(testCase, FIRST_PORT + index)
    const wrong = mismatches(testCase.expect, observed)
    failed += wrong.length > 0 ? 1 : 0
    console.log(`${wrong.length === 0 ? 'ok  ' : 'FAIL'} ${testCase.name}: ${JSON.stringify(observed)}${wrong.length ? `\n     ${wrong.join('\n     ')}` : ''}`)
  }
  process.exitCode = failed > 0 ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
