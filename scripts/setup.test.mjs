import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DECISIONS, keyOrigin, main, spawnWrangler } from './setup.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const FAKE = join(REPO, 'scripts', 'setup-fake-wrangler.mjs')
const CLI_BODY = 'console.log("wa")\n'
const SHA = createHash('sha256').update(CLI_BODY).digest('hex')
const NAME = 'wacli-claudeflare'
const ADDRESS = `https://${NAME}.acme.workers.dev`
const THEIRS = { API_TOKEN: 't'.repeat(40), AGENT_TOKEN: 'u'.repeat(40) }
const ACCOUNT = 'a'.repeat(32)

/** A checkout in a temp folder, a `wrangler` on PATH that is the fake, and a `fetch` that answers as the deployed Worker would and records where each bearer went. */
function harness(world = {}, { env = {}, lag = 0 } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'setup-test-'))
	const dir = join(root, '.fake')
	const bin = join(root, '.bin')
	mkdirSync(dir)
	mkdirSync(bin)
	mkdirSync(join(root, 'node_modules', 'wrangler'), { recursive: true })
	writeFileSync(join(root, '.nvmrc'), '22\n')
	writeFileSync(join(root, 'wrangler.jsonc'), `{\n  "name": "${NAME}",\n  "main": "src/gateway.ts",\n  "vars": { "SERVICE_MODE": "read-only", "SYNC_INTERVAL_MINUTES": "15", "ROWS_BUDGET": "70000" },\n  "previews": { "vars": { "SERVICE_MODE": "read-send" } }\n}\n`)
	writeFileSync(join(bin, 'wrangler'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`)
	chmodSync(join(bin, 'wrangler'), 0o755)
	const setWorld = (next) => writeFileSync(join(dir, 'world.json'), JSON.stringify(next))
	const getWorld = () => JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'))
	setWorld({ loggedIn: true, workers: {}, subdomain: 'acme', accounts: [{ id: ACCOUNT, name: 'Personal' }], ...world })
	let calls404 = lag
	const bearers = []
	const fetch = async (url, init = {}) => {
		const target = new URL(url)
		const current = getWorld()
		const token = /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1]
		if (token) bearers.push({ host: target.host, token })
		const worker = target.hostname.endsWith('.acme.workers.dev') ? current.workers[target.hostname.split('.')[0]] : undefined
		const respond = (status, body = '') => new Response(body, { status })
		if (!worker || calls404-- > 0) return respond(404)
		const holds = (key) => token !== undefined && worker.secrets[key] === token
		if (target.pathname === '/llms.txt') return respond(200, `# doc\n${current.wrongSha ? '0'.repeat(64) : SHA}  wa.mjs\n`)
		if (target.pathname === '/wa.mjs') return respond(200, CLI_BODY)
		if (target.pathname === '/ui') return respond(200, '<html>')
		if (target.pathname === '/v1/version') return holds('API_TOKEN') || holds('AGENT_TOKEN') ? respond(200, JSON.stringify({ auth: { mode: current.authMode ?? 'split' } })) : respond(401)
		if (target.pathname === '/v1/accounts/default/status') return holds('AGENT_TOKEN') ? respond(200, '{}') : respond(401)
		return respond(404)
	}
	let now = 0
	const lines = []
	const deps = (extra = {}) => ({ root, env: { PATH: `${bin}:${process.env.PATH}`, FAKE_WRANGLER_DIR: dir, API_TOKEN: 'decoy-from-the-environment', ...env }, fetch, now: () => now, sleep: async (ms) => void (now += ms), out: (line) => lines.push(line), interactive: false, ...extra })
	const run = async (argv, extra = {}) => {
		lines.length = 0
		const code = await main(argv, deps(extra))
		return { code, text: lines.join('\n') }
	}
	const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
	const file = (...parts) => join(root, '.install', ...parts)
	const secretsFile = (name = 'secrets.env') => (existsSync(file(name)) ? Object.fromEntries(readFileSync(file(name), 'utf8').trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) : null)
	const record = () => (existsSync(file('install.json')) ? JSON.parse(readFileSync(file('install.json'), 'utf8')) : null)
	const writeRecord = (next) => writeFileSync(file('install.json'), JSON.stringify(next))
	const worker = (name = NAME) => getWorld().workers[name]
	return { root, run, deps, fetch, bearers, file, record, writeRecord, worker, setLag: (n) => void (calls404 = n), calls, getWorld, setWorld, patchWorld: (patch) => setWorld({ ...getWorld(), ...patch }), secretsFile, mode: (...parts) => (statSync(join(root, ...parts)).mode & 0o777).toString(8) }
}

const deploys = (h) => h.calls().filter((call) => call.args[0] === 'deploy')
const varsOf = (call) => call.args.filter((arg, i, all) => all[i - 1] === '--var')

/** The end every rerun must reach: one pair, held by the Worker, `.install/secrets.env` and (its agent half) `.install/agent-token`, nothing pending, the run recorded as done. */
function assertConverged(h) {
	const pair = h.secretsFile()
	assert.ok(pair, 'secrets.env exists')
	assert.deepEqual({ API_TOKEN: h.worker().secrets.API_TOKEN, AGENT_TOKEN: h.worker().secrets.AGENT_TOKEN }, pair)
	assert.equal(readFileSync(h.file('agent-token'), 'utf8'), `${pair.AGENT_TOKEN}\n`)
	assert.equal(existsSync(h.file('secrets.env.next')), false)
	assert.equal(existsSync(h.file('lock')), false)
	assert.equal(h.record().done, true)
}

async function installed(world = {}, options = {}) {
	const h = harness(world, options)
	const first = await h.run(['--yes'])
	assert.equal(first.code, 0, first.text)
	return h
}

test('installs on a fresh account: checks, deploys with a secrets file, verifies, and prints the addresses', async () => {
	const h = harness()
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 0, text)
	assert.deepEqual(h.calls().map((call) => call.args.slice(0, 2).join(' ')), ['whoami --json', 'deployments list', 'deploy --name'])
	assert.match(text, /Your service is at https:\/\/wacli-claudeflare\.acme\.workers\.dev/)
	assert.match(text, /\/ui\b/)
	assert.match(text, /\/llms\.txt/)
	assert.match(text, /API_TOKEN in \.install\/secrets\.env/)
	assert.match(text, /all answer as they should/)
	assertConverged(h)
})

test('keeps the two secrets out of every argument, every line of output and wrangler\'s environment, and in owner-only files', async () => {
	const h = harness({}, { env: { WRANGLER_LOG: 'debug' } })
	const { text } = await h.run(['--yes'])
	const secrets = h.secretsFile()
	assert.equal(secrets.API_TOKEN.length, 64)
	assert.equal(secrets.AGENT_TOKEN.length, 64)
	assert.notEqual(secrets.API_TOKEN, secrets.AGENT_TOKEN)
	for (const secret of Object.values(secrets)) {
		assert.equal(text.includes(secret), false)
		for (const call of h.calls()) {
			assert.equal(JSON.stringify(call.args).includes(secret), false)
			assert.equal(call.stdin, '')
		}
	}
	const deploy = deploys(h)[0]
	assert.equal(deploy.secretsFile.mode, '600')
	assert.equal(deploy.secretsFile.content, `API_TOKEN=${secrets.API_TOKEN}\nAGENT_TOKEN=${secrets.AGENT_TOKEN}\n`)
	assert.deepEqual(deploy.env, []) // the decoy API_TOKEN in the installer's environment never reached wrangler, which would let it override the file
	for (const call of h.calls()) {
		assert.equal(call.log, null) // a debug log can print the upload, secrets included
		assert.equal(call.sanitize, 'true')
	}
	assert.equal(h.mode('.install'), '700')
	for (const file of ['secrets.env', 'agent-token', 'install.json']) assert.equal(h.mode('.install', file), '600')
})

test('redacts a secret even if wrangler\'s own failure output echoes one, and ignores a short value a hand-edited file holds', async () => {
	const h = await installed()
	h.patchWorld({ deployFails: `boom ${h.secretsFile().API_TOKEN}` })
	const { text } = await h.run(['--yes', '--update'])
	assert.match(text, /boom <secret>/)
	assert.equal(text.includes(h.secretsFile().API_TOKEN), false)
	h.patchWorld({ deployFails: null })
	writeFileSync(h.file('secrets.env'), `${readFileSync(h.file('secrets.env'), 'utf8')}NOTE=e\n`)
	const edited = await h.run(['--yes'])
	assert.equal(edited.code, 0, edited.text)
	assert.match(edited.text, /Your service is at/)
	assert.equal(edited.text.includes('<secret>'), false)
})

test('sends all three settings on every deploy, prints them, remembers them, and refuses a value the Worker would silently replace', async () => {
	const h = harness()
	const first = await h.run(['--yes', '--mode', 'read-send', '--interval', '30', '--budget', '50000'])
	assert.equal(first.code, 0, first.text)
	assert.deepEqual(varsOf(deploys(h)[0]), ['SERVICE_MODE:read-send', 'SYNC_INTERVAL_MINUTES:30', 'ROWS_BUDGET:50000'])
	assert.match(first.text, /SERVICE_MODE=read-send, SYNC_INTERVAL_MINUTES=30, ROWS_BUDGET=50000/)
	await h.run(['--yes', '--update'])
	assert.deepEqual(varsOf(deploys(h)[1]), ['SERVICE_MODE:read-send', 'SYNC_INTERVAL_MINUTES:30', 'ROWS_BUDGET:50000'])
	const plain = harness()
	await plain.run(['--yes'])
	assert.deepEqual(varsOf(deploys(plain)[0]), ['SERVICE_MODE:read-only', 'SYNC_INTERVAL_MINUTES:15', 'ROWS_BUDGET:70000']) // the top-level vars, never the previews'
	for (const bad of [['--mode', 'send'], ['--interval', '0'], ['--interval', '1441'], ['--interval', '1.5'], ['--budget', '2000'], ['--budget', '100001'], ['--budget', 'x']]) {
		const fresh = harness()
		const result = await fresh.run(['--yes', ...bad])
		assert.equal(result.code, 1)
		assert.match(result.text, new RegExp(`--${bad[0].slice(2)} must be`))
		assert.deepEqual(fresh.calls(), [])
	}
})

test('a setting that differs from the record is named, needs confirming, and is then deployed', async () => {
	const h = await installed()
	const refused = await h.run(['--interval', '30'], { interactive: true, ask: async () => 'no' })
	assert.equal(refused.code, 1)
	assert.match(refused.text, /changes SYNC_INTERVAL_MINUTES from 15 to 30/)
	assert.match(refused.text, /Not confirmed/)
	assert.equal(deploys(h).length, 1)
	const confirmed = await h.run(['--interval', '30'], { interactive: true, ask: async (question) => (/Type the Worker name/.test(question) ? NAME : '') })
	assert.equal(confirmed.code, 0, confirmed.text)
	assert.deepEqual(varsOf(deploys(h)[1]), ['SERVICE_MODE:read-only', 'SYNC_INTERVAL_MINUTES:30', 'ROWS_BUDGET:70000'])
	assert.equal(h.record().vars.SYNC_INTERVAL_MINUTES, '30')
})

test('the summary names the mode that was deployed', async () => {
	assert.match((await harness().run(['--yes'])).text, /Sending is off: the service only reads \(SERVICE_MODE read-only\)/)
	const sends = harness()
	const { text } = await sends.run(['--yes', '--mode', 'read-send'])
	assert.match(text, /Sending is allowed \(SERVICE_MODE read-send\)/)
	assert.equal(/Sending is off/.test(text), false)
})

/** Every row of `DECISIONS`, set up for real: whether the Worker exists, whether this checkout's record names it, and the two flags. */
const ROWS = {
	'free ours - -': { sends: 'kept' },
	'free ours update -': { sends: 'kept' },
	'free ours - rotate': { sends: 'new' },
	'free ours update rotate': { sends: 'new' },
	'free theirs - -': { sends: 'new' },
	'free theirs - rotate': { sends: 'new' },
	'free theirs update -': { refuse: /no Worker named "wacli-claudeflare" on this account to update/ },
	'free theirs update rotate': { refuse: /no Worker named "wacli-claudeflare" on this account to update/ },
	'taken ours - -': { sends: 'nothing' },
	'taken ours update -': { sends: 'none' },
	'taken ours - rotate': { sends: 'new' },
	'taken ours update rotate': { sends: 'new' },
	'taken theirs - -': { refuse: /already exists on this account and this checkout did not install it/ },
	'taken theirs - rotate': { refuse: /--rotate replaces the secrets only of a Worker this checkout installed/ },
	'taken theirs update -': { sends: 'none', confirm: /replaces its code \(its secrets are kept, and this checkout will not hold them\) of the existing Worker "wacli-claudeflare" on account a{32}, and sets SERVICE_MODE=read-only/ },
	'taken theirs update rotate': { sends: 'new', confirm: /replaces its code and its two secrets \(API_TOKEN and AGENT_TOKEN\) of the existing Worker/ },
}

test('the decision table has a test row for every case and no other', () => {
	assert.deepEqual(Object.keys(ROWS).sort(), Object.keys(DECISIONS).sort())
	assert.equal(Object.keys(DECISIONS).length, 16)
})

for (const [row, want] of Object.entries(ROWS)) {
	test(`decision: ${row}`, async () => {
		const [where, whose, update, rotate] = row.split(' ')
		const h = whose === 'ours' ? await installed() : harness(where === 'taken' ? { workers: { [NAME]: { secrets: { ...THEIRS } } } } : {})
		const old = h.secretsFile()
		if (whose === 'ours' && where === 'free') h.patchWorld({ workers: {} })
		const before = deploys(h).length
		const theirsBefore = structuredClone(h.worker())
		const flags = ['--yes', ...(update === 'update' ? ['--update'] : []), ...(rotate === 'rotate' ? ['--rotate'] : [])]
		const { code, text } = await h.run(flags)
		if (want.refuse) {
			assert.equal(code, 1, text)
			assert.match(text, want.refuse)
			assert.equal(deploys(h).length, before)
			assert.deepEqual(h.worker(), theirsBefore)
			if (whose === 'theirs') assert.equal(existsSync(h.file()), false) // refusing writes nothing
			return
		}
		assert.equal(code, 0, text)
		if (want.confirm) assert.match(text, want.confirm)
		if (want.sends === 'nothing') return assert.equal(deploys(h).length, before)
		const deploy = deploys(h).at(-1)
		assert.equal(deploys(h).length, before + 1)
		if (want.sends === 'none') assert.equal(deploy.secretsFile, undefined)
		if (want.sends === 'kept') assert.equal(deploy.secretsFile.content, `API_TOKEN=${old.API_TOKEN}\nAGENT_TOKEN=${old.AGENT_TOKEN}\n`)
		if (want.sends === 'new') {
			assert.ok(deploy.secretsFile.path.endsWith('secrets.env.next'))
			for (const value of [...Object.values(old ?? {}), ...Object.values(THEIRS)]) assert.equal(deploy.secretsFile.content.includes(value), false)
			assertConverged(h)
		}
		if (whose === 'theirs' && want.sends === 'none') {
			assert.deepEqual(h.worker().secrets, THEIRS)
			assert.match(text, /This checkout does not hold the page password/)
			assert.equal(existsSync(h.file('agent-token')), false)
		}
	})
}

test('replacing a Worker this checkout did not install asks at a terminal, and only the typed name goes on', async () => {
	const h = harness({ workers: { [NAME]: { secrets: { ...THEIRS } } } })
	const asked = []
	const refused = await h.run(['--update', '--rotate'], { interactive: true, ask: async (question) => (asked.push(question), /Worker name \[/.test(question) ? '' : 'y') })
	assert.equal(refused.code, 1)
	assert.match(refused.text, /Not confirmed\. Nothing was changed\./)
	assert.match(asked.join('\n'), /Type the Worker name \(wacli-claudeflare\)/)
	assert.deepEqual(h.worker().secrets, THEIRS)
	assert.equal(deploys(h).length, 0)
	const typed = await h.run(['--update', '--rotate'], { interactive: true, ask: async () => `${NAME}\n` })
	assert.equal(typed.code, 0, typed.text)
	assertConverged(h)
})

test('the reviewer\'s case: a fresh checkout with --yes --rotate against a Worker it did not install changes nothing', async () => {
	const h = harness({ workers: { [NAME]: { secrets: { ...THEIRS }, vars: ['x'] } } })
	const { code, text } = await h.run(['--yes', '--rotate'])
	assert.equal(code, 1)
	assert.match(text, /Pass --update --rotate/)
	assert.deepEqual(h.worker(), { secrets: THEIRS, vars: ['x'] })
})

test('a pending pair with no record is never sent to a Worker this checkout did not install', async () => {
	const h = harness({ workers: { [NAME]: { secrets: { ...THEIRS } } } })
	mkdirSync(h.file(), { recursive: true })
	writeFileSync(h.file('secrets.env.next'), `API_TOKEN=${'p'.repeat(40)}\nAGENT_TOKEN=${'q'.repeat(40)}\n`)
	const { code, text } = await h.run(['--yes', '--update'])
	assert.equal(code, 1)
	assert.match(text, /secrets\.env\.next is left from an install this checkout no longer records/)
	assert.deepEqual(h.worker().secrets, THEIRS)
	assert.equal(deploys(h).length, 0)
})

test('an adopted Worker that lacks the required secrets says to rotate, and --rotate then works because the attempt made it this checkout\'s', async () => {
	const h = harness({ workers: { [NAME]: { secrets: {} } } })
	h.patchWorld({ deployFails: 'The following required secrets have not been set: API_TOKEN' })
	const failed = await h.run(['--yes', '--update'])
	assert.equal(failed.code, 1)
	assert.match(failed.text, /Run again with --rotate to make two new ones/)
	h.patchWorld({ deployFails: null })
	const rotated = await h.run(['--yes', '--rotate'])
	assert.equal(rotated.code, 0, rotated.text)
	assertConverged(h)
})

test('only wrangler\'s own "[code: 10007]" means free: any other failure stops the run, and nothing is deployed', async () => {
	for (const listFails of ['<html>404 Not Found</html>', 'getaddrinfo ENOTFOUND api.cloudflare.com: host not found', 'This Worker does not exist', 'A request to the Cloudflare API failed. Authentication error [code: 10000]']) {
		const h = harness({ listFails, workers: { [NAME]: { secrets: { ...THEIRS } } } })
		const { code, text } = await h.run(['--yes'])
		assert.equal(code, 1, listFails)
		assert.match(text, /Could not tell whether a Worker named "wacli-claudeflare" exists, so nothing was deployed/)
		assert.match(text, /npx wrangler whoami/)
		assert.equal(deploys(h).length, 0)
		assert.deepEqual(h.worker().secrets, THEIRS)
	}
})

test('a name that cannot be a Worker name is refused before wrangler is called', async () => {
	for (const bad of ['Upper', '-lead', 'trail-', 'has space', 'a'.repeat(64)]) {
		const h = harness()
		const { code } = await h.run(['--yes', '--name', bad])
		assert.equal(code, 1, bad)
		assert.deepEqual(h.calls(), [])
	}
})

test('one checkout holds one install: another name or another account is refused', async () => {
	const h = await installed()
	const other = await h.run(['--yes', '--name', 'my-wa'])
	assert.equal(other.code, 1)
	assert.match(other.text, /holds the install of "wacli-claudeflare", and one checkout holds one install/)
	h.writeRecord({ ...h.record(), account: 'b'.repeat(32) })
	assert.match((await h.run(['--yes'])).text, /on another Cloudflare account/)
	assert.equal(deploys(h).length, 1)
})

test('asks for the name at a terminal, and takes the default on an empty answer', async () => {
	const named = harness()
	await named.run([], { interactive: true, ask: async () => ' my-wa \n' })
	assert.equal(deploys(named)[0].args[2], 'my-wa')
	const blank = harness()
	await blank.run([], { interactive: true, ask: async () => '' })
	assert.equal(deploys(blank)[0].args[2], NAME)
})

test('without a terminal it runs only with --yes, and then names the account and the Worker before it deploys', async () => {
	const h = harness()
	const refused = await h.run([])
	assert.equal(refused.code, 1)
	assert.match(refused.text, /no terminal to confirm at .* Run again with --yes/)
	assert.deepEqual(h.calls(), [])
	assert.equal(existsSync(h.file()), false)
	const { text } = await h.run(['--yes'])
	const named = text.indexOf(`Deploying "${NAME}" to account "Personal" (${ACCOUNT})`)
	assert.ok(named > 0 && named < text.indexOf('Deployed.'), text)
})

test('tells the person to sign in when wrangler is not signed in, and deploys nothing', async () => {
	const h = harness({ loggedIn: false })
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 1)
	assert.match(text, /npx wrangler login/)
	assert.equal(deploys(h).length, 0)
})

test('asks for CLOUDFLARE_ACCOUNT_ID when the login reaches several accounts', async () => {
	const accounts = [{ id: 'a' }, { id: 'b' }]
	const h = harness({ accounts })
	assert.match((await h.run(['--yes'])).text, /CLOUDFLARE_ACCOUNT_ID/)
	assert.equal(deploys(h).length, 0)
	const chosen = harness({ accounts }, { env: { CLOUDFLARE_ACCOUNT_ID: 'b' } })
	assert.equal((await chosen.run(['--yes'])).code, 0)
	assert.equal(chosen.record().account, 'b')
	assert.match((await harness({ accounts: [] }).run(['--yes'])).text, /reaches no Cloudflare account/)
})

test('refuses to run without dependencies installed, on a Node older than .nvmrc, and with a wrangler.jsonc without valid defaults', async () => {
	const h = harness()
	writeFileSync(join(h.root, '.nvmrc'), '99\n')
	assert.match((await h.run(['--yes'])).text, /Node 99 or later/)
	writeFileSync(join(h.root, '.nvmrc'), '22\n')
	writeFileSync(join(h.root, 'wrangler.jsonc'), '{ "name": "x" }\n')
	assert.match((await h.run(['--yes'])).text, /valid defaults for SERVICE_MODE/)
	const bare = harness()
	rmSync(join(bare.root, 'node_modules'), { recursive: true })
	assert.match((await bare.run(['--yes'])).text, /npm ci/)
	assert.deepEqual(bare.calls(), [])
})

test('a lock keeps two runs apart, a leftover lock says how to clear it, and every run removes its own', async () => {
	const h = harness()
	const one = []
	const two = []
	const [a, b] = await Promise.all([main(['--yes'], h.deps({ out: (line) => one.push(line) })), main(['--yes'], h.deps({ out: (line) => two.push(line) }))])
	assert.deepEqual([a, b].toSorted((x, y) => x - y), [0, 1])
	assert.match((a === 1 ? one : two).join('\n'), /Another run of the setup holds .*lock\. Wait for it to end\. If none is running .* delete that file and run again\./)
	assert.equal(deploys(h).length, 1)
	assert.equal(existsSync(h.file('lock')), false)
	writeFileSync(h.file('lock'), '999999\n')
	const blocked = await h.run(['--yes'])
	assert.equal(blocked.code, 1)
	assert.equal(existsSync(h.file('lock')), true) // not this run's to remove
	assert.equal(h.calls().length, 3)
	rmSync(h.file('lock'))
	assert.equal((await h.run(['--yes'])).code, 0)
	assert.equal(existsSync(h.file('lock')), false)
})

test('the keys go only to https with a plain host name: the address the deploy printed, or a --url confirmed this run, never one read from a file without confirming', async () => {
	for (const bad of ['http://wacli-claudeflare.acme.workers.dev', 'https://evil.example/path', 'https://user:pw@evil.example', 'https://evil.example:8443', 'https://a$(id).example', 'https://evil.example?x', 'nonsense']) {
		const h = harness()
		const { code, text } = await h.run(['--yes', '--url', bad])
		assert.equal(code, 1, bad)
		assert.match(text, /--url must be an https address/)
		assert.deepEqual(h.calls(), [])
	}
	assert.equal(keyOrigin('https://Wa.Example.test/'), 'https://wa.example.test')

	const h = await installed()
	assert.deepEqual([...new Set(h.bearers.map((sent) => sent.host))], [`${NAME}.acme.workers.dev`])
	h.bearers.length = 0
	const fromRecord = await h.run(['--yes'])
	assert.equal(fromRecord.code, 0, fromRecord.text)
	assert.deepEqual(h.bearers, [])
	assert.match(fromRecord.text, /The keys were not checked: the address comes from \.install\/install\.json/)
	h.writeRecord({ ...h.record(), url: 'https://evil.example' })
	assert.equal((await h.run(['--yes'])).code, 1) // evil.example does not answer /ui
	assert.deepEqual(h.bearers, [])
	const declined = await h.run([], { interactive: true, ask: async () => 'no' })
	assert.deepEqual(h.bearers, [])
	assert.equal(declined.code, 1) // evil.example does not answer /ui
	await h.run([], { interactive: true, ask: async () => 'evil.example' })
	assert.deepEqual([...new Set(h.bearers.map((sent) => sent.host))], ['evil.example'])
	h.bearers.length = 0
	h.writeRecord({ ...h.record(), url: 'http://evil.example' })
	const plainHttp = await h.run([], { interactive: true, ask: async () => 'evil.example' })
	assert.match(plainHttp.text, /install\.json holds no https address/)
	assert.deepEqual(h.bearers, [])
	const passed = await h.run(['--url', ADDRESS], { interactive: true, ask: async (question) => (/Type the Worker name/.test(question) ? NAME : '') })
	assert.equal(passed.code, 0, passed.text)
	assert.match(passed.text, /The two keys will be sent to wacli-claudeflare\.acme\.workers\.dev to check them\./)
	assert.deepEqual([...new Set(h.bearers.map((sent) => sent.host))], [`${NAME}.acme.workers.dev`])
})

test('asks for --url when wrangler\'s output has no address, and the rerun with it finishes', async () => {
	const h = harness({ subdomain: '' })
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 1)
	assert.match(text, /Run again with --url https:\/\/wacli-claudeflare\.<your-subdomain>\.workers\.dev .* it deploys again with the same secrets and checks there\./)
	h.patchWorld({ subdomain: 'acme' })
	const again = await h.run(['--yes', '--url', ADDRESS])
	assert.equal(again.code, 0, again.text)
	assertConverged(h)
})

test('the no-subdomain failure says where to register one, and the rerun finishes', async () => {
	const h = harness({ deployFails: 'subdomain' })
	const failed = await h.run(['--yes'])
	assert.equal(failed.code, 1)
	assert.match(failed.text, /register your subdomain/)
	h.patchWorld({ deployFails: null })
	assert.equal((await h.run(['--yes'])).code, 0)
	assertConverged(h)
})

/**
 * Every point a run can stop between writing the secrets, the deploy, the check and promoting the file, for a first install, an update and
 * a rotation. Each sets the failure up for real (the fake refuses, takes the upload and then fails, or the Worker does not answer yet) or
 * leaves the files as a killed run would, reads the instruction printed, follows it once, and expects one pair held by both sides.
 */
const CRASHES = {
	'killed after agent-token was written, before the rename': (h) => {
		renameSync(h.file('secrets.env'), h.file('secrets.env.next'))
		h.writeRecord({ ...h.record(), done: false })
	},
	'killed after the rename, before the record': (h) => h.writeRecord({ ...h.record(), done: false }),
}
const FAILURES = {
	'deploy refused before the upload': { world: { deployFails: 'Network connection lost' }, says: /Run the setup again: it deploys again/ },
	'deploy taken by Cloudflare, then reported as failed': { world: { deployFails: 'after-upload' }, says: /Run the setup again: it deploys again.*whether or not Cloudflare took this one/s },
	'deployed, and the check does not pass in time': { lag: 1000, says: /did not pass:.*Run the setup again: it deploys again/s },
}

for (const kind of ['install', 'update', 'rotate']) {
	for (const [failure, setup] of Object.entries(FAILURES)) {
		test(`failure ordering: ${kind}, ${failure}: the printed step converges`, async () => {
			const h = kind === 'install' ? harness() : await installed()
			const old = h.secretsFile()
			h.patchWorld(setup.world ?? {})
			h.setLag(setup.lag ?? 0)
			const failed = await h.run(['--yes', ...(kind === 'install' ? [] : [`--${kind}`])])
			assert.equal(failed.code, 1, failed.text)
			assert.match(failed.text, setup.says)
			if (kind !== 'install') assert.deepEqual(h.secretsFile(), old) // the working pair is never replaced before a check passes
			h.patchWorld({ deployFails: null })
			h.setLag(0)
			const rerun = await h.run(['--yes'])
			assert.equal(rerun.code, 0, rerun.text)
			assertConverged(h)
			if (kind === 'update') assert.deepEqual(h.secretsFile(), old)
			if (kind === 'rotate') assert.notDeepEqual(h.secretsFile(), old)
		})
	}
	if (kind === 'update') continue
	for (const [crash, leave] of Object.entries(CRASHES)) {
		test(`failure ordering: ${kind}, ${crash}: a plain rerun converges`, async () => {
			const h = kind === 'install' ? harness() : await installed()
			assert.equal((await h.run(['--yes', ...(kind === 'install' ? [] : ['--rotate'])])).code, 0)
			const pair = h.secretsFile()
			leave(h)
			const rerun = await h.run(['--yes'])
			assert.equal(rerun.code, 0, rerun.text)
			assertConverged(h)
			assert.deepEqual(h.secretsFile(), pair)
		})
	}
}

test('the reviewer\'s rotate case: accepted then reported failed, a plain rerun sends the new pair instead of checking the old one forever', async () => {
	const h = await installed()
	h.patchWorld({ deployFails: 'after-upload' })
	assert.equal((await h.run(['--yes', '--rotate'])).code, 1)
	h.patchWorld({ deployFails: null })
	const rerun = await h.run(['--yes'])
	assert.equal(rerun.code, 0, rerun.text)
	assertConverged(h)
	assert.equal(/did not pass/.test(rerun.text), false)
})

test('a check-only rerun whose keys fail says the Worker may hold other secrets and how to set a pair', async () => {
	const h = await installed()
	h.patchWorld({ workers: { [NAME]: { ...h.worker(), secrets: { ...THEIRS } } } })
	const { code, text } = await h.run(['--url', ADDRESS], { interactive: true, ask: async () => NAME })
	assert.equal(code, 1)
	assert.match(text, /run with --rotate to set a pair this checkout holds/)
	h.patchWorld({ workers: { [NAME]: { ...h.worker(), secrets: { ...h.secretsFile() } } } })
})

test('is idempotent: a second run changes no secret, deploys nothing, and passes', async () => {
	const h = await installed()
	const secrets = h.secretsFile()
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 0, text)
	assert.equal(deploys(h).length, 1)
	assert.deepEqual(h.secretsFile(), secrets)
	assert.match(text, /already done: skipped/)
})

test('refuses a secrets file that is not two different secrets, and a state file that is not JSON, saying a step that works', async () => {
	const h = await installed()
	writeFileSync(h.file('secrets.env'), 'API_TOKEN=short\nAGENT_TOKEN=short\n')
	const short = await h.run(['--yes'])
	assert.match(short.text, /does not hold two different secrets.*Move it away and run again with --rotate/)
	rmSync(h.file('secrets.env'))
	assert.equal((await h.run(['--yes', '--rotate'])).code, 0)
	assertConverged(h)
	writeFileSync(h.file('install.json'), '{')
	assert.match((await h.run(['--yes', '--update'])).text, /not valid JSON\. Move it away and run again/)
})

test('verification fails when the Worker is in the shared auth mode, or the CLI does not match its digest', async () => {
	const shared = harness({ authMode: 'shared' })
	const one = await shared.run(['--yes'])
	assert.equal(one.code, 1)
	assert.match(one.text, /auth mode shared \(want 200, split\)/)
	const wrong = harness({ wrongSha: true })
	assert.match((await wrong.run(['--yes'])).text, /does not match the sha256/)
})

test('verification fails when the page password is accepted as an API key', async () => {
	const h = harness()
	const leaky = (url, init) => (new URL(url).pathname === '/v1/accounts/default/status' ? Promise.resolve(new Response('{}', { status: 200 })) : h.fetch(url, init))
	const { code, text } = await h.run(['--yes'], { fetch: leaky })
	assert.equal(code, 1)
	assert.match(text, /page password answered 200 \(want 401/)
})

test('waits through a lagging deployment and passes once it answers', async () => {
	const h = harness({}, { lag: 12 })
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 0, text)
})

test('--dry-run prints the plan and reaches nothing: no wrangler call, no network, no file, no terminal needed', async () => {
	const h = harness()
	const { code, text } = await h.run(['--dry-run', '--name', 'my-wa', '--mode', 'read-only'], { fetch: async () => assert.fail('dry run used the network') })
	assert.equal(code, 0)
	assert.deepEqual(h.calls(), [])
	assert.equal(existsSync(h.file()), false)
	assert.match(text, /wrangler deploy --name my-wa --var SERVICE_MODE:read-only --var SYNC_INTERVAL_MINUTES:15 --var ROWS_BUDGET:70000 \[--secrets-file/)
})

test('--help and a bad flag print the usage, which lists every flag the parser takes', async () => {
	const h = harness()
	const help = (await h.run(['--help'])).text
	assert.match(help, /Usage: npm run setup/)
	for (const flag of ['--name', '--mode', '--interval', '--budget', '--update', '--rotate', '--url', '--yes', '--dry-run']) assert.match(help, new RegExp(`^  ${flag}\\b`, 'm'))
	const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
	for (const flag of ['--name', '--mode', '--interval', '--budget', '--update', '--rotate', '--url', '--yes', '--dry-run']) assert.match(readme, new RegExp(`^\\| \`${flag}\` \\|`, 'm'))
	const bad = await h.run(['--nope'])
	assert.equal(bad.code, 1)
	assert.match(bad.text, /Usage: npm run setup/)
})

test('runs from another working directory, as a script, and --dry-run there touches nothing and shows the repository\'s own defaults', () => {
	const elsewhere = mkdtempSync(join(tmpdir(), 'setup-cwd-'))
	const result = spawnSync(process.execPath, [join(REPO, 'scripts', 'setup.mjs'), '--dry-run'], { cwd: elsewhere, encoding: 'utf8' })
	assert.equal(result.status, 0, result.stderr)
	assert.match(result.stdout, /Dry run/)
	const vars = JSON.parse(/"vars"\s*:\s*(\{[^}]*\})/.exec(readFileSync(join(REPO, 'wrangler.jsonc'), 'utf8'))[1])
	assert.match(result.stdout, new RegExp(`SERVICE_MODE=${vars.SERVICE_MODE}, SYNC_INTERVAL_MINUTES=${vars.SYNC_INTERVAL_MINUTES}, ROWS_BUDGET=${vars.ROWS_BUDGET}`))
	assert.equal(existsSync(join(elsewhere, '.install')), false)
	assert.equal(existsSync(join(REPO, '.install')), false)
})

test('spawnWrangler reports a missing wrangler as an exit code, never a throw', async () => {
	const result = await spawnWrangler(mkdtempSync(join(tmpdir(), 'setup-none-')), { PATH: '' })(['whoami'])
	assert.equal(result.code, 127)
})

test('the install folder is ignored by git and `npm run setup` runs this script', () => {
	assert.match(readFileSync(join(REPO, '.gitignore'), 'utf8'), /^\.install\/$/m)
	assert.equal(JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).scripts.setup, 'node scripts/setup.mjs')
})
