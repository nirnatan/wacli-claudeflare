// Times the gateway's first MCP requests in a fresh workerd isolate against its later ones, over many fresh starts, from a built bundle:
//   pnpm exec wrangler deploy --dry-run --outdir <dir>
//   node scripts/mcp-first-call.mjs <dir> [starts] [legacy|modern] [--rest-first] [--profile]
// Each start is a new Miniflare (a new workerd process). The account is a stub in a worker of its own, as the object has its own isolate on the edge,
// so the client's wall time is the gateway's plus a constant dispatch cost (about 0.6 to 0.9 ms here). Local workerd reports no CPU time, so read ratios
// and the first-against-later gap, not milliseconds. `--rest-first` sends a REST call to the account first, because the isolate's first account call
// costs about 1.8 ms of its own, MCP or REST. `--profile` attaches V8's sampling profiler through the inspector and prints self time by package and
// function, and the inclusive time of a few named functions (it slows every request). Results and how they were read: `PLAN.md`, PR 8b, Perf.
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { WebSocket } from 'ws'

const args = process.argv.slice(2)
const profile = args.includes('--profile')
const [dir, startsArg = '20', era = 'legacy'] = args.filter((arg) => !arg.startsWith('--'))
if (!dir) throw new Error('usage: node scripts/mcp-first-call.mjs <bundle dir> [starts] [legacy|modern] [--rest-first] [--profile]')
const starts = Number(startsArg)
const token = randomBytes(24).toString('hex') // a throwaway API_TOKEN for this run only; never printed
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'h', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} }
const AUTH = { Authorization: `Bearer ${token}` }

/** One request as each era's official client sends it. */
function mcp(method, params = {}) {
  const headers = { ...AUTH, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
  if (era === 'modern') Object.assign(headers, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method }, method === 'tools/call' ? { 'Mcp-Name': params.name } : {})
  else headers['MCP-Protocol-Version'] = '2025-11-25'
  const body = { jsonrpc: '2.0', id: 1, method, params: era === 'modern' ? { ...params, _meta: META } : params }
  return ['http://localhost/v1/accounts/default/mcp', { method: 'POST', headers, body: JSON.stringify(body) }]
}
const initialize = mcp('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'h', version: '1' } })
const call = mcp('tools/call', { name: 'account_status', arguments: {} })
const status = ['http://localhost/v1/accounts/default/status', { headers: AUTH }]
/** @type {[string, [string, RequestInit]][]} */
const STEPS = [
  ['version', ['http://localhost/v1/version', { headers: AUTH }]],
  ...(args.includes('--rest-first') ? [['rest status', status], ['rest status#2', status]] : []),
  ...(era === 'modern' ? [] : [['initialize', initialize]]),
  ['tools/list', mcp('tools/list')],
  ['tools/call', call],
  ...(era === 'modern' ? [] : [['initialize#2', initialize]]),
  ['tools/list#2', mcp('tools/list')],
  ['tools/call#2', call],
  ['tools/list#3', mcp('tools/list')],
]

const STUB_ACCOUNT = `import { DurableObject } from 'cloudflare:workers'
export class Account extends DurableObject { execute() { return { ok: true, value: { whatsapp: 'not_linked', linked: false, syncedAt: null } } } }
export default { fetch() { return new Response(null, { status: 404 }) } }`

const INCLUSIVE = ['serveMcp', 'servedRequest', 'handleMcp', 'classifyInboundRequest', 'McpServer', 'invoke', 'answer']

/** The bundle's package regions (the `// node_modules/<package>/...` comments esbuild writes), to attribute a profile line to a package. */
const REGIONS = profile
  ? readFileSync(`${dir}/gateway.js`, 'utf8').split('\n').flatMap((line, i) => (/^\/\/ (node_modules|src)\//.test(line) ? [[i + 1, line.slice(3).replace(/^node_modules\//, '').split('/').slice(0, line.includes('@') ? 2 : 1).join('/')]] : []))
  : []
function regionOf(line) {
  let lo = 0
  let hi = REGIONS.length - 1
  let found = '(bundle)'
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (REGIONS[mid][0] <= line) [found, lo] = [REGIONS[mid][1], mid + 1]
    else hi = mid - 1
  }
  return found
}

/** Self time per function and per package, and inclusive time of the named functions, in µs, from one V8 CPU profile. */
function attribute(prof, into) {
  const byId = new Map(prof.nodes.map((node) => [node.id, node]))
  const parent = new Map(prof.nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node.id])))
  const add = (key, us) => into.set(key, (into.get(key) ?? 0) + us)
  prof.samples.forEach((id, i) => {
    const us = prof.timeDeltas[i + 1] ?? 0
    const frame = byId.get(id).callFrame
    add(`${frame.functionName || '(anon)'} ${frame.url.split('/').pop()}:${frame.lineNumber + 1}`, us)
    add(`@${frame.url.endsWith('gateway.js') ? regionOf(frame.lineNumber + 1) : frame.functionName.startsWith('(') ? frame.functionName : '(runtime)'}`, us)
    const seen = new Set()
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const name = byId.get(at).callFrame.functionName
      if (INCLUSIVE.includes(name) && !seen.has(name)) {
        seen.add(name)
        add(`=${name}`, us)
      }
    }
  })
}

function inspector(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pending = new Map()
  ws.on('message', (data) => {
    const message = JSON.parse(data)
    pending.get(message.id)?.(message.result)
  })
  const send = (method, params = {}) => new Promise((done) => {
    pending.set(++id, done)
    ws.send(JSON.stringify({ id, method, params }))
  })
  return new Promise((resolve) => ws.on('open', () => resolve({ send, close: () => ws.close() })))
}

const times = Object.fromEntries(STEPS.map(([name]) => [name, []]))
const profiles = Object.fromEntries(STEPS.map(([name]) => [name, new Map()]))
const inspectorPort = 9400 + Math.floor(Math.random() * 500)
const modules = readdirSync(dir).filter((file) => /\.(js|wasm)$/.test(file)).map((file) => ({ type: file.endsWith('.js') ? 'ESModule' : 'CompiledWasm', path: `${dir}/${file}` })).sort((a) => (a.path.endsWith('gateway.js') ? -1 : 1))
for (let start = 0; start < starts; start++) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    handleStructuredLogs: () => {},
    ...(profile ? { inspectorPort } : {}),
    workers: [
      {
        name: 'gateway', modulesRoot: dir, modules, compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'],
        durableObjects: { ACCOUNT: { className: 'Account', scriptName: 'account', useSQLite: true } },
        bindings: { API_TOKEN: token, SERVICE_MODE: 'read-only', SYNC_INTERVAL_MINUTES: '15', ROWS_BUDGET: '70000' },
        outboundService: () => new Response('no network', { status: 502 }),
      },
      { name: 'account', modules: true, script: STUB_ACCOUNT, compatibilityDate: '2026-11-01', durableObjects: { ACCOUNT: { className: 'Account', useSQLite: true } } },
    ],
  }))
  await mf.ready
  const profiler = profile ? await inspector(`ws://127.0.0.1:${inspectorPort}/core:user:gateway`) : undefined
  await profiler?.send('Profiler.enable')
  await profiler?.send('Profiler.setSamplingInterval', { interval: 20 })
  for (const [name, [url, init]] of STEPS) {
    await profiler?.send('Profiler.start')
    const began = performance.now()
    const response = await mf.dispatchFetch(url, init)
    await response.text()
    times[name].push(performance.now() - began)
    if (profiler) attribute((await profiler.send('Profiler.stop')).profile, profiles[name])
    if (response.status >= 300) throw new Error(`${name} answered ${response.status}`)
  }
  profiler?.close()
  await mf.dispose()
}

const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))]
console.log(`${starts} fresh starts, ${era}, client wall time per request`)
for (const [name, values] of Object.entries(times)) console.log(`${name.padEnd(14)} min ${Math.min(...values).toFixed(2)}  p50 ${quantile(values, 0.5).toFixed(2)}  p90 ${quantile(values, 0.9).toFixed(2)}  max ${Math.max(...values).toFixed(2)} ms`)
if (profile) {
  const ms = (us) => (us / starts / 1000).toFixed(2)
  for (const [name, sampled] of Object.entries(profiles)) {
    const entries = [...sampled]
    const packages = entries.filter(([fn]) => fn.startsWith('@') && fn !== '@(idle)').sort((a, b) => b[1] - a[1])
    console.log(`\n${name}: by package ${packages.map(([key, us]) => `${key.slice(1)} ${ms(us)}`).join(', ')}`)
    console.log(`  inclusive: ${INCLUSIVE.map((fn) => `${fn} ${ms(sampled.get(`=${fn}`) ?? 0)}`).join(', ')}`)
    for (const [key, us] of entries.filter(([fn]) => !/^[@=]|^\(idle\)/.test(fn)).sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${ms(us).padStart(6)} ms  ${key}`)
  }
}
