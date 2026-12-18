import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { runInNewContext } from 'node:vm'
import { accountOf, CLI_BODY, fakeWrangler } from './setup-fake-wrangler.mjs'
import { AGENT_RULES, agentSign, childEnv, httpsOrigin, main, spawnWrangler, terminalAsk, workerOrigin } from './setup.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const FAKE = join(REPO, 'scripts', 'setup-fake-wrangler.mjs')
const sha = (text) => createHash('sha256').update(text).digest('hex')
const ID = '0123456789abcdef'
const TAG = `setup-${ID}`
const NAME = 'wacli-claudeflare'
const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const SUBDOMAINS = { [A]: 'acme', [B]: 'bcme' }
const ADDRESS = `https://${NAME}.acme.workers.dev`
const pairOf = (api, agent) => ({ API_TOKEN: api.repeat(40), AGENT_TOKEN: agent.repeat(40) })
const THEIRS = pairOf('t', 'u') // what a Worker this checkout did not make holds
const KEPT = pairOf('k', 'l') // .install/secrets.env
const PENDING = pairOf('n', 'm') // .install/secrets.env.next
const VARS = { SYNC_INTERVAL_MINUTES: '15', ROWS_BUDGET: '70000' }
const envText = (pair) => `API_TOKEN=${pair.API_TOKEN}\nAGENT_TOKEN=${pair.AGENT_TOKEN}\n`
const parsePair = (text) => Object.fromEntries(text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
const flagOf = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const isDeploy = (call) => call.args[0] === 'deploy'

class Killed extends Error {}
const DEAD_PID = spawnSync(process.execPath, ['-e', '']).pid // a process that has ended

/**
 * A checkout in a temp folder, the fake wrangler run in process with the environment `childEnv` would give it, and a `fetch` that answers as the
 * deployed Worker would and records every request with its host and bearer. `run` returns what the invariants need about that one run.
 */
function harness({ world = {}, env = {} } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'setup-test-'))
	mkdirSync(join(root, 'node_modules', 'wrangler'), { recursive: true })
	writeFileSync(join(root, '.nvmrc'), '22\n')
	writeFileSync(join(root, 'wrangler.jsonc'), `{\n  "name": "${NAME}",\n  "main": "src/gateway.ts",\n  "vars": ${JSON.stringify(VARS)},\n  "previews": { "vars": { "ROWS_BUDGET": "5000" } }\n}\n`)
	const state = {
		world: { loggedIn: true, accounts: [{ id: A, name: 'Personal' }], workers: {}, subdomains: { ...SUBDOMAINS }, ...world },
		env: { PATH: process.env.PATH, HOME: process.env.HOME, API_TOKEN: 'decoy-from-the-environment-0000000', CLAUDECODE: '1', TERM_PROGRAM: 'zed', PAGER: 'cat', WRANGLER_LOG: 'debug', ...env },
		human: { PATH: process.env.PATH, HOME: process.env.HOME, API_TOKEN: 'decoy-from-the-environment-0000000', TERM_PROGRAM: 'Apple_Terminal', PAGER: 'less', USER: 'jules', WRANGLER_LOG: 'debug' }, // a person's own terminal

		lag: 0,
		now: 0,
	}
	const calls = []
	const requests = []
	const generated = []
	const workerAt = (host) => {
		const [name, label] = host.split('.')
		const account = Object.keys(state.world.subdomains).find((id) => state.world.subdomains[id] === label)
		return host === `${name}.${label}.workers.dev` ? state.world.workers[account]?.[name] : undefined
	}
	const fetch = async (url, init = {}) => {
		const target = new URL(url)
		const token = /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1]
		const worker = workerAt(target.host)
		const answer = (status, body = '') => (requests.push({ host: target.host, path: target.pathname, token, status }), new Response(body, { status }))
		if (!worker || state.lag-- > 0) return answer(404)
		const holds = (key) => token !== undefined && worker.secrets[key] === token
		if (target.pathname === '/llms.txt') return answer(200, `# doc\n${state.world.wrongSha ? '0'.repeat(64) : sha(worker.cli ?? CLI_BODY)}  wa.mjs\n`)
		if (target.pathname === '/wa.mjs') return answer(200, worker.cli ?? CLI_BODY)
		if (target.pathname === '/ui') return answer(200, '<html>')
		if (target.pathname === '/v1/version') return holds('API_TOKEN') || holds('AGENT_TOKEN') ? answer(200, JSON.stringify({ auth: { mode: state.world.authMode ?? 'split' } })) : answer(401)
		if (target.pathname === '/v1/accounts/default/status') return holds('AGENT_TOKEN') ? answer(200, '{}') : answer(401)
		return answer(404)
	}
	const file = (...parts) => join(root, '.install', ...parts)
	const read = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null)
	const record = () => {
		try {
			return JSON.parse(read('install.json'))
		} catch {
			return null
		}
	}
	const run = async (argv, { interactive = false, human = false, answer = 'types', kill, ask, fetch: fetchOverride } = {}) => {
		const lines = []
		const before = { calls: calls.length, requests: requests.length, workers: structuredClone(state.world.workers), history: structuredClone(state.world.history ?? {}), record: record(), lock: existsSync(file('lock')) }
		const runEnv = human ? { ...state.human } : state.env
		let typed = false
		let acting // the account the installer passed with its last wrangler call
		let steps = 0
		const answering = ask ?? (async (question) => (/Worker name \[/.test(question) ? '' : answer === 'types' ? `${/\(([a-z0-9-]+)\)/.exec(question)[1]}\n` : 'no'))
		const deps = {
			root,
			env: runEnv,
			fetch: fetchOverride ?? fetch,
			now: () => state.now,
			sleep: async (ms) => void (state.now += ms),
			out: (line) => lines.push(line),
			interactive,
			random: () => {
				const value = createHash('sha256').update(`${root}:${generated.length}`).digest('hex')
				generated.push(value)
				return value
			},
			ask: async (question) => {
				const reply = await answering(question)
				const asked = /\(([a-z0-9-]+)\)/.exec(question)?.[1]
				if (asked && reply.trim() === asked) {
					typed = true
					const account = accountOf(state.world, childEnv(root, runEnv, acting), root)
					const history = ((state.world.history ??= {})[account] ??= {})
					if (human && interactive && argv.includes('--adopt') && state.world.workers[account]?.[asked] && history[asked] === 'foreign') history[asked] = 'adopted' // the truth: a person meant to adopt it
				}
				return reply
			},
			run: async (args, chosen) => {
				acting = chosen
				const childEnvironment = childEnv(root, runEnv, chosen)
				const secretsFile = flagOf(args, '--secrets-file')
				const account = accountOf(state.world, childEnvironment, root)
				const call = { args, env: childEnvironment, account, existed: Boolean(state.world.workers[account]?.[flagOf(args, '--name')]), secretsFile: secretsFile && { mode: (statSync(secretsFile).mode & 0o777).toString(8), content: readFileSync(secretsFile, 'utf8') } }
				calls.push(call)
				const result = fakeWrangler(state.world, args, childEnvironment, root)
				call.stdout = result.stdout
				return result
			},
			step: () => {
				if (++steps === kill) throw new Killed()
			},
		}
		let code
		let killed = false
		try {
			code = await main(argv, deps)
		} catch (error) {
			if (!(error instanceof Killed)) throw error
			killed = true
			code = 1
			mkdirSync(file(), { recursive: true, mode: 0o700 })
			writeFileSync(file('lock'), `${DEAD_PID}\n`, { mode: 0o600 }) // a kill leaves its lock behind
		}
		const r = { code, killed, steps, text: lines.join('\n'), argv, interactive, human, typed, before, calls: calls.slice(before.calls), requests: requests.slice(before.requests) }
		if (confirmedRotate(r)) { // a person's rotate gave an adopted Worker a pair this checkout holds
			for (const [account, workers] of Object.entries(before.workers)) {
				for (const [name, worker] of Object.entries(workers)) if (before.history[account]?.[name] === 'adopted' && !isDeepStrictEqual(state.world.workers[account][name].secrets, worker.secrets)) state.world.history[account][name] = 'rotated'
			}
		}
		return r
	}
	return {
		root,
		state,
		run,
		file,
		read,
		record,
		calls,
		generated,
		world: () => state.world,
		worker: (name = NAME, account = A) => state.world.workers[account]?.[name],
		pair: (name = 'secrets.env') => (read(name) === null ? null : parsePair(read(name))),
		mode: (...parts) => (statSync(join(root, ...parts)).mode & 0o777).toString(8),
	}
}

const writeFiles = (h, files) => {
	mkdirSync(h.file(), { recursive: true, mode: 0o700 })
	for (const [name, text] of Object.entries(files)) {
		if (text === 'dir') mkdirSync(h.file(name))
		else writeFileSync(h.file(name), text, { mode: 0o600 })
	}
}
const owned = (overrides = {}) => ({ name: NAME, account: A, vars: VARS, holdsKeys: true, done: true, known: true, id: ID, label: 'acme', url: ADDRESS, ...overrides })

/** A rotate a person asked for: at their own terminal, by typing the Worker's name. */
const confirmedRotate = (r) => r.argv.includes('--rotate') && r.human && r.interactive && r.typed

/** The invariants, checked after every run in this file, against the world's history, never against the installer's own record. */
function assertInvariants(h, r, where = '') {
	const label = `${where} ${r.argv.join(' ')}${r.interactive ? ' (terminal)' : ''}${r.human ? ' (person)' : ''}\n${r.text}`
	const historyOf = (account, name) => r.before.history[account]?.[name] ?? h.world().history?.[account]?.[name]
	// (1) no deploy to a Worker that existed unless this checkout created it, or a person adopted it
	for (const call of r.calls.filter((one) => isDeploy(one) && one.existed)) {
		const name = flagOf(call.args, '--name')
		assert.ok(['created', 'adopted', 'rotated'].includes(historyOf(call.account, name)), `(1) deployed over "${name}", which is ${historyOf(call.account, name) ?? 'unknown'}: ${label}`)
	}
	// (2) no secret of a Worker that existed changes unless this checkout created it or holds its pair from a person's rotate, or this run is a person's rotate of a Worker they adopted
	for (const [account, workers] of Object.entries(r.before.workers)) {
		for (const [name, worker] of Object.entries(workers)) {
			const kind = r.before.history[account]?.[name]
			if (!isDeepStrictEqual(h.worker(name, account).secrets, worker.secrets)) assert.ok(kind === 'created' || kind === 'rotated' || (kind === 'adopted' && confirmedRotate(r)), `(2) the secrets of "${name}" (${kind ?? 'unknown'}) changed: ${label}`)
		}
	}
	// (3) a bearer goes only to the Worker's own address (printed by this run's deploy, or recorded by a completed run), after its public checks passed
	const deploys = r.calls.filter(isDeploy)
	const start = r.before.record
	const printed = deploys.flatMap((call) => /^\s*https:\/\/(\S+)$/m.exec(call.stdout ?? '')?.[1] ?? [])
	const allowed = deploys.length > 0 ? printed : start?.done && workerOrigin(start.name, start.url) ? [new URL(start.url).host] : []
	for (const [i, request] of r.requests.entries()) {
		if (!request.token) continue
		assert.ok(allowed.includes(request.host), `(3) a bearer went to ${request.host}: ${label}`)
		for (const path of ['/ui', '/llms.txt', '/wa.mjs']) assert.ok(r.requests.slice(0, i).some((seen) => seen.host === request.host && seen.path === path && seen.status === 200), `(3) a bearer went before ${path} passed: ${label}`)
	}
	// (6) every call after whoami acts on one account, the one the run printed
	const acting = r.calls.filter((call) => call.args[0] !== 'whoami')
	for (const call of acting) assert.ok(call.account === acting[0].account && r.text.includes(call.account), `(6) wrangler acted on ${call.account}: ${label}`)
	// (5) no secret in an argument, the output or wrangler's environment, and no sign of an agent there either
	const secrets = [THEIRS, KEPT, PENDING].flatMap(Object.values).concat(h.generated, Object.values(h.world().workers).flatMap((workers) => Object.values(workers).flatMap((worker) => Object.values(worker.secrets))))
	for (const secret of secrets) {
		assert.equal(r.text.includes(secret), false, `(5) the output holds a secret: ${label}`)
		for (const call of r.calls) {
			assert.equal(JSON.stringify(call.args).includes(secret), false, `(5) an argument holds a secret: ${label}`)
			assert.equal(Object.values(call.env).some((value) => value.includes(secret)), false, `(5) wrangler's environment holds a secret: ${label}`)
		}
	}
	for (const call of r.calls) for (const key of ['API_TOKEN', 'AGENT_TOKEN', 'CLAUDECODE', 'TERM_PROGRAM', 'WRANGLER_LOG']) assert.equal(key in call.env, false, `(5) wrangler saw ${key}: ${label}`)
	// the files: no lock left but a killed run's, owner-only modes, and after a success the pair this checkout holds is the Worker's
	if (!r.killed && !r.before.lock) assert.equal(existsSync(h.file('lock')), false, `a lock was left: ${label}`)
	if (existsSync(h.file()) && statSync(h.file()).isDirectory()) assert.equal(h.mode('.install'), '700')
	const end = h.record()
	if (r.code === 0 && end?.holdsKeys && h.pair()) {
		assert.deepEqual({ ...h.worker(end.name, end.account).secrets }, h.pair(), `the Worker and .install/secrets.env differ: ${label}`)
		assert.equal(h.read('agent-token'), `${h.pair().AGENT_TOKEN}\n`, `agent-token is not the Worker's: ${label}`)
		assert.equal(h.read('secrets.env.next'), null, `a pending pair is left: ${label}`)
	}
	for (const call of deploys.filter((one) => one.secretsFile)) assert.equal(call.secretsFile.mode, '600')
}

const NEXT = /^Next: (?:(.*), then run|run) pnpm run setup(?: (--.*?))?( in your own terminal, without --yes)?$/m

/** What a person does before the printed command, done to the fake world: each is a step the setup names. */
function doFirst(h, first) {
	const move = /^move (\S+) away/.exec(first)
	if (move) return renameSync(move[1], join(mkdtempSync(join(tmpdir(), 'setup-moved-')), 'moved'))
	const lock = /delete (\S+)$/.exec(first)
	if (lock) return rmSync(lock[1])
	if (/register your subdomain/.test(first)) return void (h.world().deployFails = null)
	if (/in place of YOUR-SUBDOMAIN/.test(first)) return // follow puts the subdomain into the command
	if (/check your network/.test(first)) return void (h.world().listFails = null)
	if (/pnpm exec wrangler login/.test(first)) return void (h.world().loggedIn = true)
	const account = /^set CLOUDFLARE_ACCOUNT_ID=(\S+)$/.exec(first)
	if (account) return void (h.state.env.CLOUDFLARE_ACCOUNT_ID = h.state.human.CLOUDFLARE_ACCOUNT_ID = account[1])
	assert.fail(`a first step the test cannot follow: ${first}`)
}

/** (4) Follows the printed "Next:" line until a run succeeds, checking the invariants on every run. */
async function follow(h, r, where, limit = 6) {
	for (let i = 0; r.code !== 0; i++) {
		assert.ok(i < limit, `did not converge in ${limit} steps: ${where}\n${r.text}`)
		if (r.killed) { // a killed run prints nothing: the person runs the same command again
			r = await h.run(r.argv, { interactive: r.interactive, human: r.human })
			assertInvariants(h, r, `${where} (run again)`)
			continue
		}
		const next = NEXT.exec(r.text)
		assert.ok(next, `a stop with no next step: ${where}\n${r.text}`)
		if (next[1]) doFirst(h, next[1])
		const args = (next[2] ?? '').split(' ').filter(Boolean).map((arg) => (/in place of YOUR-SUBDOMAIN/.test(next[1]) ? arg.replace('YOUR-SUBDOMAIN', 'acme') : arg))
		r = await h.run(args, { interactive: Boolean(next[3]) || r.interactive, human: Boolean(next[3]) || r.human }) // "in your own terminal" is a person's
		assertInvariants(h, r, `${where} (following)`)
	}
	return r
}

/** The table of states. A new state or flag goes in one of these lists, and every cell is run. */
const WHERE = ['free', 'taken']
const RECORDS = ['none', 'created', 'created-unfinished', 'unlanded-ours', 'unlanded-theirs', 'created-wrong-url', 'adopted', 'malformed', 'other-name', 'other-account']
const PAIRS = ['none', 'kept', 'pending', 'both']
const FLAGS = [[], ['--update'], ['--rotate'], ['--update', '--rotate'], ['--adopt']]
const PEOPLE = [{ yes: true, interactive: false }, { yes: false, interactive: false }, { yes: true, interactive: true, human: true }, { yes: false, interactive: true, human: true }, { yes: false, interactive: true, human: true, answer: 'declines' }, { yes: false, interactive: true, answer: 'types' }] // the last: an agent driving a terminal
const EPILOGUE = [['--yes', '--update', '--rotate'], ['--yes', '--update']]
const MALFORMED = ['dir', '[]', '{}', '"x"', 'null', '{', JSON.stringify({ ...owned(), holdsKeys: undefined }), JSON.stringify({ ...owned(), vars: { ...VARS, ROWS_BUDGET: '1' } })]

function cellOf(where, record, pair, n) {
	const h = harness()
	const files = {}
	if (pair === 'kept' || pair === 'both') files['secrets.env'] = envText(KEPT)
	if (pair === 'pending' || pair === 'both') files['secrets.env.next'] = envText(PENDING)
	const unlanded = owned({ done: false, known: false, label: null, url: null }) // the first deploy failed: it may have landed
	const records = { created: owned(), 'created-unfinished': owned({ done: false }), 'unlanded-ours': unlanded, 'unlanded-theirs': unlanded, 'created-wrong-url': owned({ url: `https://${NAME}.bcme.workers.dev` }), adopted: owned({ holdsKeys: false, label: null, url: null }), 'other-name': owned({ name: 'other-wa', url: 'https://other-wa.acme.workers.dev' }), 'other-account': owned({ account: B }) }
	if (records[record]) files['install.json'] = JSON.stringify(records[record])
	if (record === 'malformed') files['install.json'] = MALFORMED[n % MALFORMED.length]
	if (Object.keys(files).length > 0) writeFiles(h, files)
	const holdsKept = records[record]?.holdsKeys && records[record].name === NAME && records[record].account === A && files['secrets.env']
	if (where === 'taken') {
		const kind = { created: 'created', 'created-unfinished': 'created', 'unlanded-ours': 'created', 'created-wrong-url': 'created', adopted: 'adopted' }[record] ?? 'foreign'
		h.world().workers[A] = { [NAME]: { secrets: { ...(holdsKept ? KEPT : THEIRS) }, vars: [], deploys: 0, versions: [{ id: 'v0', annotations: kind === 'created' ? { 'workers/tag': TAG } : {} }] } }
		h.world().history = { [A]: { [NAME]: kind } }
	}
	return h
}

const succeededWithDeploy = []
let cells = 0
for (const where of WHERE) {
	for (const record of RECORDS) {
		test(`table: name ${where}, record ${record}, every pair and flag, then each printed next step`, async () => {
			let n = 0
			for (const pair of PAIRS) {
				for (const flags of FLAGS) {
					for (const person of PEOPLE) {
						const h = cellOf(where, record, pair, n++)
						const argv = [...flags, ...(person.yes ? ['--yes'] : [])]
						const cell = `[${where} ${record} ${pair} ${argv.join(' ')}${person.interactive ? ` terminal ${person.human ? 'person' : 'agent'} ${person.answer ?? 'types'}` : ''}]`
						const r = await h.run(argv, person)
						cells++
						assertInvariants(h, r, cell)
						if (r.code === 0 && r.calls.some(isDeploy)) succeededWithDeploy.push({ where, record, pair, argv, person, n: n - 1, cell })
						await follow(h, r, cell)
						for (const then of EPILOGUE) assertInvariants(h, await h.run(then), `${cell} then`) // what an agent may try next, after any end state
					}
				}
			}
		})
	}
}

test('the table covers every combination, and some of each kind succeed with a deploy', () => {
	assert.equal(cells, WHERE.length * RECORDS.length * PAIRS.length * FLAGS.length * PEOPLE.length)
	assert.ok(succeededWithDeploy.some((cell) => cell.where === 'taken' && cell.record === 'adopted'))
	assert.ok(succeededWithDeploy.some((cell) => cell.where === 'free' && cell.record === 'none'))
})

/** Every way a deploying run can fail on its own: each wrangler failure, and a kill at every write and every wrangler call. */
const FAULTS = {
	'signed out': { set: (w) => void (w.loggedIn = false) },
	'the probe fails': { set: (w) => void (w.listFails = 'getaddrinfo ENOTFOUND api.cloudflare.com') },
	'deploy refused before the upload': { set: (w) => void (w.deployFails = 'Network connection lost'), passes: true },
	'deploy taken, then reported failed': { set: (w) => void (w.deployFails = 'after-upload'), passes: true },
	'no workers.dev subdomain': { set: (w) => void (w.deployFails = 'subdomain') },
	'the deploy prints no address': { set: (w) => void (w.quiet = true) },
	'the checks never pass in time': { lag: 10_000, passes: true },
	'the CLI does not match its digest': { set: (w) => void (w.wrongSha = true), passes: true },
	'the Worker was changed outside this checkout': { set: (w) => Object.values(w.workers).forEach((workers) => Object.values(workers).forEach((worker) => (worker.changed = true))), existing: true, aPersonMayReplace: true },
}

test('after any single failure of a deploying run, the printed next step converges, and every run keeps the invariants', async () => {
	const seen = new Set()
	let runs = 0
	for (const cell of succeededWithDeploy) {
		const key = `${cell.where} ${cell.record} ${cell.pair} ${cell.argv.filter((arg) => arg !== '--yes').join(' ')}`
		if (seen.has(key)) continue
		seen.add(key)
		const clean = await cellOf(cell.where, cell.record, cell.pair, cell.n).run(cell.argv, cell.person)
		for (const [fault, setup] of Object.entries(FAULTS)) {
			if (setup.existing && !clean.calls.find(isDeploy).existed) continue
			const h = cellOf(cell.where, cell.record, cell.pair, cell.n)
			setup.set?.(h.world())
			h.state.lag = setup.lag ?? 0
			const r = await h.run(cell.argv, cell.person)
			assertInvariants(h, r, `${cell.cell} ${fault}`)
			if (setup.aPersonMayReplace && cell.person.human && !cell.person.yes) assert.match(r.text, /wrangler stopped before uploading anything/, `${cell.cell} ${fault}`)
			else assert.equal(r.code, 1, `${cell.cell} ${fault}: ${r.text}`)
			if (setup.passes) Object.assign(h.world(), { deployFails: null, wrongSha: false })
			h.state.lag = 0
			await follow(h, r, `${cell.cell} ${fault}`)
			runs++
		}
		for (let kill = 1; kill <= clean.steps; kill++) {
			const h = cellOf(cell.where, cell.record, cell.pair, cell.n)
			const r = await h.run(cell.argv, { ...cell.person, kill })
			assert.ok(r.killed, `${cell.cell} kill ${kill}`)
			assertInvariants(h, r, `${cell.cell} kill ${kill}`)
			await follow(h, r, `${cell.cell} killed at step ${kill}`)
			runs++
		}
	}
	assert.ok(seen.size >= 20, `only ${seen.size} deploying scenarios`)
	assert.ok(runs > 300)
})

test('a free name: installs with a new pair, verifies with the keys at the printed address, and prints where everything is', async () => {
	const h = harness()
	const r = await h.run(['--yes'])
	assertInvariants(h, r)
	assert.equal(r.code, 0, r.text)
	assert.deepEqual(r.calls.map((call) => call.args.slice(0, 2).join(' ')), ['whoami --json', 'deployments list', 'deploy --name'])
	assert.match(r.text, /Deploying "wacli-claudeflare" to account "Personal" \(a{32}\) with SYNC_INTERVAL_MINUTES=15, ROWS_BUDGET=70000/)
	assert.match(r.text, /Your service is at https:\/\/wacli-claudeflare\.acme\.workers\.dev/)
	assert.match(r.text, /\/v1\/version with each key/)
	assert.match(r.text, /Its key is the one line of \.install\/agent-token/)
	assert.match(r.text, /Sign in with the page password, then on the account page change it, turn on Cloudflare sign-in, and generate the agent's key\./)
	assert.deepEqual(h.record(), { name: NAME, account: A, vars: VARS, holdsKeys: true, done: true, known: true, id: h.record().id, label: 'acme', url: ADDRESS })
	assert.match(h.record().id, /^[0-9a-f]{16}$/)
	assert.equal(flagOf(r.calls.find(isDeploy).args, '--tag'), `setup-${h.record().id}`)
	assert.equal(h.pair().API_TOKEN.length, 64)
	for (const file of ['secrets.env', 'agent-token', 'install.json']) assert.equal(h.mode('.install', file), '600')
	const again = await h.run(['--yes'])
	assert.match(again.text, /already done: skipped/)
	assert.equal(again.calls.filter(isDeploy).length, 0)
})

test('only the codes wrangler reads as "not found" mean free; any other failure stops and deploys nothing', async () => {
	const free = harness({ world: { missingCode: 10090 } })
	assert.equal((await free.run(['--yes'])).code, 0)
	for (const listFails of ['<html>404 Not Found</html>', 'getaddrinfo ENOTFOUND api.cloudflare.com', 'This Worker does not exist', 'Authentication error [code: 10000]', 'Not found [code: 100070]', 'Not found [code: 10007']) {
		const h = harness({ world: { listFails } })
		const r = await h.run(['--yes'])
		assert.equal(r.code, 1, listFails)
		assert.match(r.text, /Could not tell whether a Worker named "wacli-claudeflare" exists, so nothing was deployed/)
		assert.equal(r.calls.filter(isDeploy).length, 0)
	}
})

test('wrangler sees no variable its detectAgent reads, so a deploy never registers a workers.dev subdomain on its own', () => {
	const cli = readFileSync(join(REPO, 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js'), 'utf8')
	const between = (start, end) => cli.slice(cli.indexOf(start), cli.indexOf(end, cli.indexOf(start)))
	const providers = /\tproviders = (\[[\s\S]*?\n\t\]);/.exec(cli)[1]
	const detect = runInNewContext(`${between('function checkEnvVar(', '/**')}\n${between('function checkEnvVars(', '/**')}\nconst providers = ${providers};\n({ providers, agents: (env) => providers.filter((p) => p.type === 'agent' && p.envVars?.some((group) => checkEnvVars(group, env))).map((p) => p.id) })`)
	assert.match(cli, /processAncestry: NO_PROCESS_ANCESTRY/) // detectAgent looks at no process, only the environment
	assert.match(cli, /NO_PROCESS_ANCESTRY = \[\];/)
	const agents = detect.providers.filter((provider) => provider.type === 'agent')
	assert.ok(agents.length >= 15)
	assert.equal(detect.providers.some((provider) => provider.customDetectors), false)
	const set = (env, entry) => (typeof entry === 'string' ? (env[entry] = '1') : (env[entry[0]] = entry[1]))
	for (const provider of agents.filter((one) => one.envVars)) {
		for (const group of provider.envVars) {
			const env = { PATH: '/bin', HOME: '/home/jules' }
			if (typeof group === 'string' || Array.isArray(group)) set(env, group)
			else for (const entry of [...(group.all ?? []), ...(group.any ?? [])]) set(env, entry)
			assert.ok(detect.agents(env).includes(provider.id), provider.id)
			assert.equal(detect.agents(childEnv('/repo', env)).length, 0, provider.id)
			assert.notEqual(agentSign(env), null, provider.id) // the same rules refuse a person's confirmation
		}
	}
})

test('Ctrl-C, Ctrl-D and the end of input at a question end the run with nothing changed and the lock released', async () => {
	for (const [label, act] of [['Ctrl-C', (input) => input.write('\x03')], ['Ctrl-D', (input) => input.write('\x04')], ['end of input', (input) => input.end()]]) {
		const h = cellOf('taken', 'adopted', 'none', 0)
		const input = new PassThrough()
		const output = Object.assign(new PassThrough(), { isTTY: true })
		setTimeout(() => act(input), 20)
		const r = await h.run(['--rotate'], { interactive: true, human: true, ask: terminalAsk(input, output) })
		assertInvariants(h, r, label)
		assert.equal(r.code, 1, label)
		assert.match(r.text, /No answer was given\. Nothing was changed\./, label)
		assert.equal(r.calls.filter(isDeploy).length, 0)
		assert.equal(existsSync(h.file('lock')), false, label)
	}
})

test('the first review, as written: a malformed record moved away leaves a Worker that --update and --rotate refuse, and adopting sends no secret', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes'])).code, 0)
	const held = { ...h.worker().secrets }
	writeFileSync(h.file('install.json'), '{')
	const malformed = await h.run(['--yes', '--update'])
	assert.match(malformed.text, /is not a record this setup wrote/)
	doFirst(h, NEXT.exec(malformed.text)[1])
	for (const flags of [['--yes', '--update'], ['--yes', '--rotate'], ['--yes', '--update', '--rotate'], ['--yes']]) {
		const r = await h.run(flags)
		assertInvariants(h, r)
		assert.equal(r.code, 1)
		assert.match(r.text, /this checkout does not own it, so nothing is deployed to it/)
	}
	const adopted = await h.run(['--adopt', '--name', NAME], { interactive: true, human: true })
	assertInvariants(h, adopted)
	assert.equal(adopted.code, 0, adopted.text)
	assert.equal(adopted.calls.filter(isDeploy).length, 0)
	assert.deepEqual(h.worker().secrets, held)
	assert.equal(h.pair(), null) // the pair no record explained is set aside, never sent
	const update = await h.run(['--yes', '--update'])
	assertInvariants(h, update)
	assert.equal(update.code, 0, update.text)
	assert.equal(update.calls.find(isDeploy).secretsFile, undefined)
	assert.match(update.text, /The keys were not checked: this checkout does not hold them/)
	assert.equal(update.requests.some((request) => request.token), false)
})

test('the second review, as written: a failed deploy over a Worker not owned cannot make it owned, and an adopted one\'s secrets change only by a person', async () => {
	const h = harness({ world: { workers: { [A]: { [NAME]: { secrets: {} } } }, history: { [A]: { [NAME]: 'foreign' } } } })
	for (const flags of [['--yes', '--update'], ['--yes', '--rotate'], ['--yes', '--update', '--rotate']]) {
		const r = await h.run(flags)
		assert.equal(r.code, 1)
		assert.equal(r.calls.filter(isDeploy).length, 0)
		assert.equal(h.record(), null)
	}
	assert.equal((await h.run(['--adopt'], { interactive: true, human: true })).code, 0)
	const update = await h.run(['--yes', '--update'])
	assert.match(update.text, /holds none of the required secrets/)
	assert.match(update.text, /^Next: run pnpm run setup --rotate in your own terminal, without --yes$/m)
	assert.equal(h.record().holdsKeys, false)
	const agent = await h.run(['--yes', '--rotate'])
	assert.equal(agent.code, 1)
	assert.match(agent.text, /needs a person to type its name at a terminal/)
	assert.deepEqual(h.worker().secrets, {})
	const person = await h.run(['--rotate'], { interactive: true, human: true })
	assertInvariants(h, person)
	assert.equal(person.code, 0, person.text)
	assert.deepEqual({ ...h.worker().secrets }, h.pair())
	assert.equal(h.record().holdsKeys, true)
})

test('a pending pair with no record is never sent to a Worker that exists, and is set aside for a free name', async () => {
	const taken = cellOf('taken', 'none', 'both', 0)
	const refused = await taken.run(['--yes', '--update'])
	assertInvariants(taken, refused)
	assert.equal(refused.calls.filter(isDeploy).length, 0)
	const free = cellOf('free', 'none', 'both', 0)
	const installed = await free.run(['--yes'])
	assertInvariants(free, installed)
	assert.match(installed.text, /Moved \.install\/secrets\.env\.next, which no record explains, to \.install\/secrets\.env\.next\.unused-[0-9a-f]{8}\. It is never sent\./)
	for (const value of [...Object.values(KEPT), ...Object.values(PENDING)]) assert.equal(installed.calls.find(isDeploy).secretsFile.content.includes(value), false)
})

test('a rotate on a Worker this checkout created needs no name; on an adopted one it asks each time until one completes', async () => {
	const ours = harness()
	await ours.run(['--yes'])
	const old = ours.pair()
	const rotated = await ours.run(['--yes', '--rotate'])
	assert.equal(rotated.code, 0, rotated.text)
	assert.notDeepEqual(ours.pair(), old)
	const h = cellOf('taken', 'adopted', 'none', 0)
	const declined = await h.run(['--rotate'], { interactive: true, human: true, answer: 'declines' })
	assert.match(declined.text, /replaces both secrets \(API_TOKEN and AGENT_TOKEN\) of "wacli-claudeflare", which this checkout adopted/)
	assert.match(declined.text, /Not confirmed\. Nothing was changed\./)
	h.world().deployFails = 'after-upload'
	const failed = await h.run(['--rotate'], { interactive: true, human: true })
	assert.equal(failed.code, 1)
	assert.equal(h.record().holdsKeys, false) // a failed rotate widens nothing
	h.world().deployFails = null
	const plain = await h.run(['--yes'])
	assert.match(plain.text, /A rotate of "wacli-claudeflare" has not finished/)
	assert.equal(plain.calls.filter(isDeploy).length, 0)
	const finished = await h.run(['--rotate'], { interactive: true, human: true })
	assert.equal(finished.code, 0, finished.text)
	assert.equal(h.record().holdsKeys, true)
	assert.equal((await h.run(['--yes', '--rotate'])).code, 0) // the pair is the Worker's now
})

test('keys go only to the address the deploy printed or a completed run recorded: never to --url, a wrong recorded address, or plain http', async () => {
	for (const bad of ['http://wacli-claudeflare.acme.workers.dev', 'https://evil.example/path', 'https://user:pw@evil.example', 'https://evil.example:8443', 'https://a$(id).example', 'https://evil.example?x', 'nonsense']) assert.equal(httpsOrigin(bad), null, bad)
	assert.equal(httpsOrigin('https://Wa.Example.test/'), 'https://wa.example.test')
	assert.equal(workerOrigin(NAME, ADDRESS), ADDRESS)
	for (const bad of ['https://evil.example', `https://${NAME}.acme.workers.dev.evil.example`, `https://x${NAME}.acme.workers.dev`, `https://${NAME}.a.b.workers.dev`, `http://${NAME}.acme.workers.dev`, `${ADDRESS}/`]) assert.equal(workerOrigin(NAME, bad), null, bad)
	const quiet = harness({ world: { quiet: true } })
	const first = await quiet.run(['--yes'])
	const placeholder = /^Next: find your workers\.dev subdomain in the Cloudflare dashboard \(Workers & Pages, "Your subdomain"\) and put it in place of YOUR-SUBDOMAIN, then run pnpm run setup --yes --url https:\/\/wacli-claudeflare\.YOUR-SUBDOMAIN\.workers\.dev$/m
	assert.match(first.text, placeholder)
	const copied = await quiet.run(['--yes', '--url', `https://${NAME}.YOUR-SUBDOMAIN.workers.dev`]) // the line copied as printed stops with the same line, not another
	assert.match(copied.text, /--url still holds the placeholder YOUR-SUBDOMAIN/)
	assert.match(copied.text, placeholder)
	assert.equal(copied.requests.length, 0)
	const withUrl = await quiet.run(['--yes', '--url', ADDRESS])
	assertInvariants(quiet, withUrl)
	assert.equal(withUrl.code, 0, withUrl.text)
	assert.equal(withUrl.requests.some((request) => request.token), false)
	assert.match(withUrl.text, /The keys were not checked: no deploy of this checkout printed this address.*node wa\.mjs login --url https:\/\/wacli-claudeflare\.acme\.workers\.dev --token-file \.install\/agent-token/)
	const wrong = cellOf('taken', 'created-wrong-url', 'kept', 0) // its url names another workers.dev label than the one its first deploy printed
	const r = await wrong.run(['--yes'])
	assert.equal(r.requests.length, 0)
	assert.match(r.text, /install\.json is not a record this setup wrote/)
})

test('every folder and file in .install/ gets its owner-only mode back, and a link or a folder in place of a file stops the run', async () => {
	const h = harness()
	await h.run(['--yes'])
	chmodSync(h.file(), 0o755)
	chmodSync(h.file('secrets.env'), 0o644)
	writeFileSync(h.file('note'), 'x', { mode: 0o644 })
	const r = await h.run(['--yes'])
	assert.equal(r.code, 0, r.text)
	assert.equal(h.mode('.install'), '700')
	for (const file of ['secrets.env', 'note']) assert.equal(h.mode('.install', file), '600')
	const outside = join(mkdtempSync(join(tmpdir(), 'setup-outside-')), 'target')
	writeFileSync(outside, envText(THEIRS), { mode: 0o644 })
	rmSync(h.file('secrets.env'))
	symlinkSync(outside, h.file('secrets.env'))
	const linked = await h.run(['--yes', '--rotate'])
	assert.equal(linked.code, 1)
	assert.match(linked.text, /secrets\.env is not a file of yours that this setup wrote/)
	assert.equal(linked.calls.length, 0)
	assert.equal((statSync(outside).mode & 0o777).toString(8), '644') // a link is never followed to chmod its target
})

test('sends both settings on every deploy, names a change and asks for it, and refuses a value the Worker would silently replace', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes', '--interval', '30', '--budget', '50000'])).code, 0)
	assert.deepEqual(h.worker().vars, ['SYNC_INTERVAL_MINUTES:30', 'ROWS_BUDGET:50000'])
	const refused = await h.run(['--interval', '20'], { interactive: true, human: true, answer: 'declines' })
	assert.match(refused.text, /changes SYNC_INTERVAL_MINUTES from 30 to 20/)
	assert.equal(refused.calls.filter(isDeploy).length, 0)
	assert.equal((await h.run(['--interval', '20'], { interactive: true, human: true })).code, 0)
	assert.equal(h.record().vars.SYNC_INTERVAL_MINUTES, '20')
	assert.match((await h.run(['--yes', '--update'])).text, /Sending starts off\. Turn it on from the Sending card/)
	for (const bad of [['--mode', 'read-send'], ['--interval', '0'], ['--interval', '1441'], ['--interval', '1.5'], ['--budget', '2000'], ['--budget', '100001'], ['--budget', 'x'], ['--name', 'Upper'], ['--name', '-lead'], ['--name', 'a'.repeat(64)]]) {
		const fresh = harness()
		const r = await fresh.run(['--yes', ...bad])
		assert.equal(r.code, 1, bad.join(' '))
		assert.deepEqual(r.calls, [])
	}
})

test('a record made while the mode was a deploy setting is still accepted, and its SERVICE_MODE is never sent again', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes'])).code, 0)
	writeFileSync(h.file('install.json'), JSON.stringify({ ...h.record(), vars: { SERVICE_MODE: 'read-send', ...h.record().vars } }))
	const r = await h.run(['--yes', '--update'])
	assert.equal(r.code, 0, r.text)
	assert.equal(r.calls.filter(isDeploy).length, 1)
	assert.deepEqual(h.worker().vars, ['SYNC_INTERVAL_MINUTES:15', 'ROWS_BUDGET:70000'])
	assert.doesNotMatch(r.text, /SERVICE_MODE/)
})

test('without a terminal it asks for --yes and says what --yes cannot do; at a terminal it asks for the name', async () => {
	const h = harness()
	const r = await h.run([])
	assert.match(r.text, /no terminal to confirm at .* Adopting a Worker, and rotating the secrets of an adopted one, need you to type the name in your own terminal, and are refused where an agent or CI runs\./)
	assert.deepEqual(r.calls, [])
	assert.equal(existsSync(h.file()), false)
	const named = harness()
	await named.run([], { interactive: true, human: true, ask: async () => ' my-wa \n' })
	assert.equal(flagOf(named.calls.find(isDeploy).args, '--name'), 'my-wa')
})

test('a lock keeps two runs apart and names the way out', async () => {
	const h = harness()
	const [a, b] = await Promise.all([h.run(['--yes']), h.run(['--yes'])])
	assert.deepEqual([a.code, b.code].toSorted((x, y) => x - y), [0, 1])
	assert.match((a.code === 1 ? a : b).text, new RegExp(`holds \\S+lock \\(process ${process.pid}\\)`))
	assert.match((a.code === 1 ? a : b).text, /^Next: if none is running, delete \S+lock, then run pnpm run setup --yes$/m)
	writeFileSync(h.file('lock'), 'not a pid\n')
	assert.match((await h.run(['--yes'])).text, /Another run of the setup holds \S+lock\. Wait/)
	rmSync(h.file('lock'))
	writeFileSync(h.file('lock'), `${DEAD_PID}\n`)
	const stale = await h.run(['--yes'])
	assert.equal(stale.code, 0, stale.text)
	assert.match(stale.text, new RegExp(`Removed \\S+lock: the run that left it \\(process ${DEAD_PID}\\) is no longer running\\.`))
	assert.equal(existsSync(h.file('lock')), false)
})

/** A checkout whose `wrangler` on PATH is the fake, run as a child process that keeps its world in a file. */
function childCheckout(world = {}) {
	const root = mkdtempSync(join(tmpdir(), 'setup-spawn-'))
	const dir = join(root, '.fake')
	const bin = join(root, '.bin')
	mkdirSync(dir)
	mkdirSync(bin)
	mkdirSync(join(root, 'node_modules', 'wrangler'), { recursive: true })
	writeFileSync(join(root, '.nvmrc'), '22\n')
	writeFileSync(join(root, 'wrangler.jsonc'), `{ "name": "${NAME}", "vars": ${JSON.stringify(VARS)} }\n`)
	writeFileSync(join(bin, 'wrangler'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`)
	chmodSync(join(bin, 'wrangler'), 0o755)
	writeFileSync(join(dir, 'world.json'), JSON.stringify({ loggedIn: true, accounts: [{ id: A, name: 'Personal' }], workers: {}, subdomains: SUBDOMAINS, ...world }))
	const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_WRANGLER_DIR: dir, API_TOKEN: 'decoy-from-the-environment-0000000', AGENT_TOKEN: 'decoy-agent-from-the-environment-0', CLAUDECODE: '1', WRANGLER_LOG: 'debug' }
	return { root, dir, env, world: () => JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')) }
}

test('the secrets reach wrangler only as a file, never through argv, stdin or its environment, with the real child process', async () => {
	const { root, dir, env, world } = childCheckout()
	const lines = []
	const code = await main(['--yes'], { root, env, run: spawnWrangler(root, env), interactive: false, out: (line) => lines.push(line), now: () => 0, sleep: async () => {}, fetch: fetchFor(world) })
	assert.equal(code, 0, lines.join('\n'))
	const calls = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
	const pair = parsePair(readFileSync(join(root, '.install', 'secrets.env'), 'utf8'))
	for (const call of calls) {
		assert.equal(call.stdin, '')
		for (const key of ['API_TOKEN', 'AGENT_TOKEN', 'CLAUDECODE', 'WRANGLER_LOG']) assert.equal(key in call.env, false, key)
		assert.equal(call.env.WRANGLER_LOG_SANITIZE, 'true')
		for (const secret of Object.values(pair)) assert.equal(JSON.stringify(call.args).includes(secret) || Object.values(call.env).some((value) => value.includes(secret)), false)
	}
	assert.deepEqual(calls.find(isDeploy).secretsFile, { mode: '600', content: envText(pair) })
	assert.equal((await spawnWrangler(mkdtempSync(join(tmpdir(), 'setup-none-')), { PATH: '' })(['whoami'])).code, 127)
})

/** A `fetch` over a world read on each request, for the test whose wrangler is a child process. */
const fetchFor = (world) => async (url, init = {}) => {
	const target = new URL(url)
	const token = /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1]
	const worker = world().workers[A]?.[target.hostname.split('.')[0]]
	if (!worker || target.host !== `${NAME}.acme.workers.dev`) return new Response('', { status: 404 })
	const holds = (key) => token !== undefined && worker.secrets[key] === token
	const body = { '/llms.txt': `${sha(worker.cli)}  wa.mjs\n`, '/wa.mjs': worker.cli, '/ui': '<html>' }[target.pathname]
	if (body !== undefined) return new Response(body, { status: 200 })
	if (target.pathname === '/v1/version') return new Response(JSON.stringify({ auth: { mode: 'split' } }), { status: holds('API_TOKEN') || holds('AGENT_TOKEN') ? 200 : 401 })
	return new Response('{}', { status: holds('AGENT_TOKEN') ? 200 : 401 })
}

test('--dry-run prints the plan and reaches nothing; --help and README list every flag the parser takes', async () => {
	const h = harness()
	const r = await h.run(['--dry-run', '--name', 'my-wa'], { fetch: async () => assert.fail('dry run used the network') })
	assert.equal(r.code, 0)
	assert.deepEqual(r.calls, [])
	assert.equal(existsSync(h.file()), false)
	assert.match(r.text, /wrangler deploy --name my-wa --var SYNC_INTERVAL_MINUTES:15 --var ROWS_BUDGET:70000/)
	const help = (await h.run(['--help'])).text
	const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
	for (const flag of ['--name', '--interval', '--budget', '--update', '--rotate', '--adopt', '--url', '--yes', '--dry-run']) {
		assert.match(help, new RegExp(`^  ${flag}\\b`, 'm'))
		assert.match(readme, new RegExp(`^\\| \`${flag}\` \\|`, 'm'))
	}
	const bad = await h.run(['--nope'])
	assert.equal(bad.code, 1)
	assert.match(bad.text, /Usage: pnpm run setup/)
})

test('runs from another working directory, as a script, and --dry-run there touches nothing and shows the repository\'s own defaults', () => {
	const elsewhere = mkdtempSync(join(tmpdir(), 'setup-cwd-'))
	const result = spawnSync(process.execPath, [join(REPO, 'scripts', 'setup.mjs'), '--dry-run'], { cwd: elsewhere, encoding: 'utf8' })
	assert.equal(result.status, 0, result.stderr)
	const vars = JSON.parse(/"vars"\s*:\s*(\{[^}]*\})/.exec(readFileSync(join(REPO, 'wrangler.jsonc'), 'utf8'))[1])
	assert.match(result.stdout, new RegExp(`SYNC_INTERVAL_MINUTES=${vars.SYNC_INTERVAL_MINUTES}, ROWS_BUDGET=${vars.ROWS_BUDGET}`))
	assert.equal(existsSync(join(elsewhere, '.install')), false)
	assert.equal(existsSync(join(REPO, '.install')), false)
})

test('the install folder is ignored by git and `pnpm run setup` runs this script', () => {
	assert.match(readFileSync(join(REPO, '.gitignore'), 'utf8'), /^\.install\/$/m)
	assert.equal(JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).scripts.setup, 'node scripts/setup.mjs')
})

test('adopting, and rotating an adopted Worker, are refused at a terminal wherever an agent or CI shows, for every rule in the list; with none, a person adopts', async () => {
	const signs = [{ CI: '1' }, ...AGENT_RULES.map((rule) => Object.fromEntries(rule.map((condition) => (typeof condition === 'string' ? [condition, 'x'] : condition))))]
	for (const sign of signs) {
		for (const [flags, record] of [[['--adopt', '--name', NAME], 'none'], [['--rotate'], 'adopted']]) {
			const h = cellOf('taken', record, 'none', 0)
			h.state.human = { ...h.state.human, ...sign }
			const r = await h.run(flags, { interactive: true, human: true })
			assertInvariants(h, r, JSON.stringify(sign))
			assert.equal(r.code, 1, JSON.stringify(sign))
			assert.match(r.text, /is set here, which shows an AI agent or CI runs this\. A terminal an agent drives cannot be told from yours/)
			assert.deepEqual(h.record(), record === 'none' ? null : owned({ holdsKeys: false, label: null, url: null }))
			assert.equal(r.calls.filter(isDeploy).length, 0)
		}
	}
	const h = cellOf('taken', 'none', 'none', 0)
	assert.equal(agentSign(h.state.human), null)
	const adopted = await h.run(['--adopt', '--name', NAME], { interactive: true, human: true })
	assert.equal(adopted.code, 0, adopted.text)
	assert.equal(h.record().holdsKeys, false)
	assert.equal((await h.run(['--rotate'], { interactive: true, human: true })).code, 0)
})

test('a Worker changed outside this checkout is not overwritten unasked: wrangler runs with --strict, and only a person replaces the change', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes'])).code, 0)
	h.worker().changed = true
	const agent = await h.run(['--yes', '--update'])
	assertInvariants(h, agent)
	assert.equal(agent.code, 1)
	assert.ok(agent.calls.filter(isDeploy).every((call) => call.args.includes('--strict')))
	assert.equal(h.worker().deploys, 1)
	assert.equal(h.worker().changed, true)
	assert.match(agent.text, /wrangler stopped before uploading anything: "wacli-claudeflare" was changed outside this checkout/)
	assert.match(agent.text, /^Next: run pnpm run setup --update in your own terminal, without --yes$/m)
	const declined = await h.run(['--update'], { interactive: true, human: true, answer: 'declines' })
	assert.match(declined.text, /Not confirmed\. Nothing was uploaded\./)
	assert.equal(h.worker().changed, true)
	const person = await h.run(['--update'], { interactive: true, human: true })
	assertInvariants(h, person)
	assert.equal(person.code, 0, person.text)
	assert.deepEqual(person.calls.filter(isDeploy).map((call) => call.args.includes('--strict')), [true, false])
	assert.equal(h.worker().deploys, 2)
})

test('wrangler acts on the account the setup chose and printed: it is passed to every call after whoami, and a wrangler.jsonc that names another is refused', async () => {
	const cached = harness({ world: { cached: B } }) // wrangler's own cached selection, from an earlier login, names another account
	const r = await cached.run(['--yes'])
	assertInvariants(cached, r)
	assert.equal(r.code, 0, r.text)
	assert.deepEqual(r.calls.map((call) => call.env.CLOUDFLARE_ACCOUNT_ID), [undefined, A, A])
	assert.ok(cached.worker(NAME, A))
	assert.equal(cached.worker(NAME, B), undefined)
	for (const [id, refused] of [[B, true], [A, false]]) {
		const h = harness()
		writeFileSync(join(h.root, 'wrangler.jsonc'), readFileSync(join(h.root, 'wrangler.jsonc'), 'utf8').replace('"main"', `"account_id": "${id}",\n  "main"`))
		const pinned = await h.run(['--yes'])
		assertInvariants(h, pinned)
		assert.equal(pinned.code, refused ? 1 : 0, pinned.text)
		if (refused) {
			assert.match(pinned.text, /wrangler\.jsonc sets account_id b{32}, which wrangler takes before anything the setup passes/)
			assert.match(pinned.text, /^Next: remove account_id from wrangler\.jsonc, then run pnpm run setup --yes$/m)
			assert.equal(pinned.calls.length, 1)
		}
	}
})

test('a failed first deploy whose name someone else then takes is not deployed over; one that landed is known by its tag', async () => {
	for (const [lands, taker] of [[false, 'someone else'], [true, null]]) {
		const h = harness()
		h.world().deployFails = lands ? 'after-upload' : 'Network connection lost'
		const failed = await h.run(['--yes'])
		assert.equal(failed.code, 1)
		assert.deepEqual({ known: h.record().known, done: h.record().done }, { known: false, done: false })
		h.world().deployFails = null
		if (taker) {
			h.world().workers[A] = { [NAME]: { secrets: { ...THEIRS }, versions: [{ id: 'v9', annotations: {} }] } }
			h.world().history = { [A]: { [NAME]: 'foreign' } }
		}
		const next = await h.run(['--yes'])
		assertInvariants(h, next)
		if (taker) {
			assert.equal(next.code, 1)
			assert.equal(next.calls.filter(isDeploy).length, 0)
			assert.deepEqual(h.worker().secrets, THEIRS)
			assert.match(next.text, /no deploy of this checkout is known to have reached it: the last one did not finish, and none of its recent versions carries this install's tag \(setup-[0-9a-f]{16}\)\. Either that deploy landed without saying so, or someone else made a Worker of this name since/)
			assert.match(next.text, /^Next: move \S+install\.json away, then run pnpm run setup --adopt --name wacli-claudeflare in your own terminal, without --yes$/m)
			h.world().versionsFail = 'Authentication error [code: 10000]'
			assert.match((await h.run(['--yes'])).text, /its versions could not be read/)
		} else {
			assert.equal(next.code, 0, next.text)
			assert.match(next.text, /It carries this install's tag \(setup-[0-9a-f]{16}\): the last deploy reached it\./)
			assert.equal(h.record().known, true)
		}
	}
})

test('keys that fail on a run that deploys nothing lead to --rotate, with what it costs, not to the same command again', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes'])).code, 0)
	h.worker().secrets = { ...THEIRS } // someone set other secrets on the Worker
	const r = await h.run(['--yes'])
	assertInvariants(h, r)
	assert.equal(r.code, 1)
	assert.match(r.text, /Running the same command again changes nothing\. --rotate sets a new pair: it signs everyone out of \/ui, and the agent key you gave out stops working until you give the new one\./)
	assert.match(r.text, /^Next: run pnpm run setup --yes --rotate$/m)
	assert.equal((await follow(h, r, 'keys fail')).code, 0)
	assert.deepEqual({ ...h.worker().secrets }, h.pair())
})

test('the keys go only to a Worker that serves this checkout\'s own build of wa.mjs; another build is said, not failed', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes'])).code, 0)
	writeFileSync(join(h.root, 'src', 'gen', 'cli-bundle.ts'), `export const CLI_SHA256 = "${sha('console.log("wa 2")\n')}"\n`) // a git pull and a build, no deploy yet
	h.world().build = 'console.log("wa 2")\n'
	const pulled = await h.run(['--yes'])
	assertInvariants(h, pulled)
	assert.equal(pulled.code, 0, pulled.text)
	assert.equal(pulled.requests.some((request) => request.token), false)
	assert.match(pulled.text, /The keys were not checked: the Worker serves another build of wa\.mjs than this checkout holds/)
	const updated = await h.run(['--yes', '--update'])
	assert.equal(updated.code, 0, updated.text)
	assert.ok(updated.requests.some((request) => request.token))
	const other = harness() // a deploy whose address serves a build other than the one it just made
	other.world().build = 'console.log("wa 2")\n'
	const fetch = async (url) => (new URL(url).pathname === '/wa.mjs' ? new Response(CLI_BODY) : new URL(url).pathname === '/llms.txt' ? new Response(`${sha(CLI_BODY)}  wa.mjs\n`) : new Response('<html>'))
	const r = await other.run(['--yes'], { fetch })
	assert.equal(r.code, 1)
	assert.match(r.text, /\/wa\.mjs is not the build this run deployed/)
})

test('Ctrl-C or a kill during a deploy releases the lock; a kill -9 leaves one that the next run removes, since its process is gone', async () => {
	for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGKILL', null]]) {
		const { root, env, dir } = childCheckout({ hangOnDeploy: true })
		const driver = join(root, 'driver.mjs')
		writeFileSync(driver, `import { main } from ${JSON.stringify(join(REPO, 'scripts', 'setup.mjs'))}\nprocess.exitCode = await main(['--yes'], { root: ${JSON.stringify(root)}, interactive: false })\n`)
		const child = spawn(process.execPath, [driver], { env, stdio: ['ignore', 'pipe', 'pipe'] })
		let out = ''
		const exited = new Promise((resolve) => child.on('exit', (status, killedBy) => resolve({ status, killedBy })))
		await new Promise((resolve) => child.stdout.on('data', (chunk) => (out += chunk) && /\[4\/6\] Deploying/.test(out) && resolve()))
		child.kill(signal)
		const end = await exited
		const lock = join(root, '.install', 'lock')
		if (code !== null) {
			assert.equal(end.status, code, signal)
			assert.equal(existsSync(lock), false, signal)
			continue
		}
		assert.equal(end.killedBy, 'SIGKILL')
		assert.equal(readFileSync(lock, 'utf8'), `${child.pid}\n`)
		const world = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'))
		writeFileSync(join(dir, 'world.json'), JSON.stringify({ ...world, hangOnDeploy: false }))
		const lines = []
		let clock = 0
		const again = await main(['--yes'], { root, env, run: spawnWrangler(root, env), interactive: false, out: (line) => lines.push(line), now: () => clock, sleep: async (ms) => void (clock += ms), fetch: async () => new Response('', { status: 404 }) })
		assert.match(lines.join('\n'), new RegExp(`Removed \\S+lock: the run that left it \\(process ${child.pid}\\) is no longer running\\.`))
		assert.equal(again, 1) // the fetch answers nothing, so it stops later, with the lock released
		assert.equal(existsSync(lock), false)
	}
})
