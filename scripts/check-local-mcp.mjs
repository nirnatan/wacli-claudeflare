// Starts `wrangler dev --local` with a throwaway AGENT_TOKEN (given with --var, the only way wrangler keeps it) and drives the MCP endpoint with the
// official SDK clients, as a Claude client would: a 2025 client (initialize), a current client at its default, and a current client pinned to 2026-07-28.
// It prints statuses, tool names and counts, never a token, a name or a text.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { argsFor, CASES, envFileFor, startGroup, stopAll, stopOnSignals } from './check-local-auth.mjs'

const PORT = 8795
const READY_MS = 90_000
export const EXPECTED_TOOLS = ['account_status', 'sync', 'chats_list', 'chats_get', 'chats_lookup', 'chats_find', 'messages_list', 'messages_search', 'messages_since', 'messages_get', 'contacts_list', 'media_get']

/** What the check read off one client: the steps it took, as lines with no value in them but a status, a name or a count. */
export const describeRun = (label, { tools, status, refused, unknown, whatsapp }) => [
  `${label}: listed ${tools.length} tools${JSON.stringify(tools) === JSON.stringify(EXPECTED_TOOLS) ? ' (the expected ones, in order)' : ' (NOT the expected ones)'}`,
  `${label}: account_status ${status}, whatsapp ${whatsapp}`,
  `${label}: an argument the tool does not take refused as ${refused}`,
  `${label}: a tool that is not listed ${unknown}`,
]

const textOf = (result) => JSON.parse(result.content[0].text)

async function exercise(client) {
  const { tools } = await client.listTools()
  const status = await client.callTool({ name: 'account_status', arguments: {} })
  const refused = await client.callTool({ name: 'account_status', arguments: { connect: true } })
  let unknown
  try {
    await client.callTool({ name: 'auth_start', arguments: { method: 'qr' } })
    unknown = 'was answered (WRONG)'
  } catch {
    unknown = 'is refused'
  }
  await client.close()
  return { tools: tools.map((tool) => tool.name), status: status.isError ? 'failed' : 'ok', whatsapp: textOf(status).whatsapp, refused: refused.isError ? textOf(refused).error.code : 'not refused (WRONG)', unknown }
}

async function waitUntilUp(base, child) {
  const until = Date.now() + READY_MS
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`wrangler exited with ${child.exitCode}`)
    try {
      await fetch(`${base}/v1/version`)
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  throw new Error('wrangler dev did not answer in time')
}

async function main() {
  stopOnSignals()
  const scratch = mkdtempSync(join(tmpdir(), 'check-local-mcp-'))
  const tokens = { api: randomBytes(24).toString('hex'), agent: randomBytes(24).toString('hex') }
  const split = CASES.find((each) => each.name === 'AGENT_TOKEN given with --var')
  const envFile = join(scratch, 'secrets.env')
  writeFileSync(envFile, envFileFor(split, tokens), { mode: 0o600 })
  const child = startGroup('pnpm', ['exec', ...argsFor(split, { port: PORT, envFile, persistTo: join(scratch, 'state'), tokens })], scratch)
  let failed = false
  try {
    const base = `http://127.0.0.1:${PORT}`
    await waitUntilUp(base, child)
    const url = new URL(`${base}/v1/accounts/default/mcp`)
    const headers = { Authorization: `Bearer ${tokens.agent}` }

    const noToken = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' })
    console.log(`no token: ${noToken.status}, WWW-Authenticate ${noToken.headers.get('www-authenticate')}`)
    const wrong = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokens.api}` }, body: '{}' })
    console.log(`the API token: ${wrong.status}`)
    const get = await fetch(url, { headers })
    console.log(`GET with the agent token: ${get.status}`)
    const list = (id) => ({ jsonrpc: '2.0', id, method: 'tools/list' })
    const batch = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' }, body: JSON.stringify([list(1), list(2)]) })
    const batchCode = (await batch.json()).error?.code
    console.log(`a batch of two: ${batch.status} ${batchCode}`)
    failed ||= batch.status !== 400 || batchCode !== -32600

    const runs = [
      ['2025 client (SDK 1.32.2, initialize)', new ClientV1({ name: 'check', version: '1' }), new TransportV1(url, { requestInit: { headers } })],
      ['current client at its default', new Client({ name: 'check', version: '1' }), new StreamableHTTPClientTransport(url, { requestInit: { headers } })],
      ['current client pinned to 2026-07-28', new Client({ name: 'check', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } }), new StreamableHTTPClientTransport(url, { requestInit: { headers } })],
    ]
    for (const [label, client, transport] of runs) {
      await client.connect(transport)
      const seen = await exercise(client)
      for (const line of describeRun(label, seen)) console.log(line)
      failed ||= JSON.stringify(seen.tools) !== JSON.stringify(EXPECTED_TOOLS) || seen.refused !== 'params' || seen.unknown !== 'is refused'
    }
  } finally {
    stopAll()
  }
  console.log(failed ? 'FAIL' : 'ok')
  process.exitCode = failed ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
