import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main, spawnWrangler } from './setup.mjs'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const FAKE = join(REPO, 'scripts', 'setup-fake-wrangler.mjs')
const CLI_BODY = 'console.log("wa")\n'
const SHA = createHash('sha256').update(CLI_BODY).digest('hex')

/** A checkout in a temp folder, a `wrangler` on PATH that is the fake, and a `fetch` that answers as the deployed Worker would. */
function harness(world = {}, { env = {}, lag = 0 } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'setup-test-'))
	const dir = join(root, '.fake')
	const bin = join(root, '.bin')
	mkdirSync(dir)
	mkdirSync(bin)
	mkdirSync(join(root, 'node_modules', 'wrangler'), { recursive: true })
	writeFileSync(join(root, '.nvmrc'), '22\n')
	writeFileSync(join(root, 'wrangler.jsonc'), '{\n  "name": "wacli-claudeflare",\n  "main": "src/gateway.ts"\n}\n')
	writeFileSync(join(bin, 'wrangler'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`)
	chmodSync(join(bin, 'wrangler'), 0o755)
	const setWorld = (next) => writeFileSync(join(dir, 'world.json'), JSON.stringify(next))
	const getWorld = () => JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'))
	setWorld({ loggedIn: true, workers: {}, subdomain: 'acme', ...world })
	let calls404 = lag
	const fetch = async (url, init = {}) => {
		const target = new URL(url)
		const current = getWorld()
		const worker = current.workers[target.hostname.split('.')[0]]
		const respond = (status, body = '') => new Response(body, { status })
		if (!worker || calls404-- > 0) return respond(404)
		const token = /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1]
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
	const run = async (argv, extra = {}) => {
		lines.length = 0
		const code = await main(argv, { root, env: { PATH: `${bin}:${process.env.PATH}`, FAKE_WRANGLER_DIR: dir, API_TOKEN: 'decoy-from-the-environment', ...env }, fetch, now: () => now, sleep: async (ms) => void (now += ms), out: (line) => lines.push(line), ...extra })
		return { code, text: lines.join('\n') }
	}
	const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
	const secretsFile = (name = 'secrets.env') => {
		const path = join(root, '.install', name)
		return existsSync(path) ? Object.fromEntries(readFileSync(path, 'utf8').trim().split('\n').map((line) => line.split('='))) : null
	}
	return { root, run, fetch, setLag: (n) => void (calls404 = n), calls, getWorld, setWorld, secretsFile, mode: (...parts) => (statSync(join(root, ...parts)).mode & 0o777).toString(8) }
}

const deploys = (h) => h.calls().filter((call) => call.args[0] === 'deploy')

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
})

test('keeps the two secrets out of every argument, every line of output and wrangler\'s environment, and in owner-only files', async () => {
	const h = harness()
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
	assert.equal(h.mode('.install'), '700')
	for (const file of ['secrets.env', 'agent-token', 'install.json']) assert.equal(h.mode('.install', file), '600')
	assert.equal(readFileSync(join(h.root, '.install', 'agent-token'), 'utf8'), `${secrets.AGENT_TOKEN}\n`)
	assert.equal(existsSync(join(h.root, '.install', 'secrets.env.next')), false)
})

test('redacts a secret even if wrangler\'s own failure output echoes one', async () => {
	const h = harness()
	await h.run(['--yes'])
	h.setWorld({ ...h.getWorld(), workers: {}, deployFails: `boom ${h.secretsFile().API_TOKEN}` })
	const { text } = await h.run(['--yes', '--rotate'])
	assert.match(text, /boom <secret>/)
	assert.equal(text.includes(h.secretsFile().API_TOKEN), false)
})

test('passes the settings as --var, remembers them, and refuses a value the Worker would silently replace', async () => {
	const h = harness()
	assert.equal((await h.run(['--yes', '--mode', 'read-send', '--interval', '30', '--budget', '50000'])).code, 0)
	assert.deepEqual(deploys(h)[0].args.filter((arg, i, all) => all[i - 1] === '--var'), ['SERVICE_MODE:read-send', 'SYNC_INTERVAL_MINUTES:30', 'ROWS_BUDGET:50000'])
	await h.run(['--update'])
	assert.deepEqual(deploys(h)[1].args.filter((arg, i, all) => all[i - 1] === '--var'), ['SERVICE_MODE:read-send', 'SYNC_INTERVAL_MINUTES:30', 'ROWS_BUDGET:50000'])
	for (const bad of [['--mode', 'send'], ['--interval', '0'], ['--interval', '1441'], ['--interval', '1.5'], ['--budget', '2000'], ['--budget', '100001'], ['--budget', 'x']]) {
		const fresh = harness()
		const result = await fresh.run(['--yes', ...bad])
		assert.equal(result.code, 1)
		assert.match(result.text, new RegExp(`--${bad[0].slice(2)} must be`))
		assert.deepEqual(fresh.calls(), [])
	}
})

test('does not pass --var when no setting was chosen, so the tracked defaults apply', async () => {
	const h = harness()
	await h.run(['--yes'])
	assert.equal(deploys(h)[0].args.includes('--var'), false)
})

test('refuses a name already used on the account unless told this is an update', async () => {
	const h = harness({ workers: { 'wacli-claudeflare': { secrets: { API_TOKEN: 'theirs' } } } })
	const refused = await h.run(['--yes'])
	assert.equal(refused.code, 1)
	assert.match(refused.text, /already exists on this account and this checkout did not install it/)
	assert.equal(deploys(h).length, 0)
	assert.equal(existsSync(join(h.root, '.install')), false) // refusing writes nothing
	const other = await h.run(['--yes', '--name', 'my-wa'])
	assert.equal(other.code, 0, other.text)
	assert.equal(deploys(h)[0].args[2], 'my-wa')
})

test('--update replaces the code of an existing Worker without sending any secret, and checks only what it can without keys', async () => {
	const h = harness({ workers: { 'wacli-claudeflare': { secrets: { API_TOKEN: 'theirs' } } } })
	const { code, text } = await h.run(['--update'])
	assert.equal(code, 0, text)
	assert.equal(deploys(h)[0].args.includes('--secrets-file'), false)
	assert.equal(h.secretsFile(), null)
	assert.deepEqual(h.getWorld().workers['wacli-claudeflare'].secrets, { API_TOKEN: 'theirs' })
	assert.match(text, /keys cannot be checked from here/)
})

test('a name that cannot be a Worker name is refused before wrangler is called', async () => {
	for (const bad of ['Upper', '-lead', 'trail-', 'has space', 'a'.repeat(64)]) {
		const h = harness()
		const { code } = await h.run(['--yes', '--name', bad])
		assert.equal(code, 1, bad)
		assert.deepEqual(h.calls(), [])
	}
})

test('asks for the name at a terminal, and takes the default on an empty answer', async () => {
	const named = harness()
	await named.run([], { interactive: true, ask: async () => ' my-wa \n' })
	assert.equal(deploys(named)[0].args[2], 'my-wa')
	const blank = harness()
	await blank.run([], { interactive: true, ask: async () => '' })
	assert.equal(deploys(blank)[0].args[2], 'wacli-claudeflare')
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
	const chosen = harness({ accounts }, { env: { CLOUDFLARE_ACCOUNT_ID: 'a' } })
	assert.equal((await chosen.run(['--yes'])).code, 0)
})

test('stops when it cannot tell whether the name is taken, instead of guessing', async () => {
	const h = harness({ listFails: 'network unreachable' })
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 1)
	assert.match(text, /Could not tell whether a Worker named/)
	assert.equal(deploys(h).length, 0)
})

test('refuses to run without dependencies installed, and on a Node older than .nvmrc', async () => {
	const h = harness()
	writeFileSync(join(h.root, '.nvmrc'), '99\n')
	assert.match((await h.run(['--yes'])).text, /Node 99 or later/)
	writeFileSync(join(h.root, '.nvmrc'), '22\n')
	const bare = harness()
	await import('node:fs').then(({ rmSync }) => rmSync(join(bare.root, 'node_modules'), { recursive: true }))
	assert.match((await bare.run(['--yes'])).text, /npm ci/)
	assert.deepEqual(bare.calls(), [])
})

test('resumes after a failed deploy: no workers.dev subdomain says what to do, and the next run reuses the same secrets', async () => {
	const h = harness({ deployFails: 'subdomain' })
	const failed = await h.run(['--yes'])
	assert.equal(failed.code, 1)
	assert.match(failed.text, /register your subdomain/)
	const pending = h.secretsFile('secrets.env.next')
	assert.ok(pending)
	assert.equal(h.secretsFile(), null)
	h.setWorld({ ...h.getWorld(), deployFails: null })
	const resumed = await h.run(['--yes'])
	assert.equal(resumed.code, 0, resumed.text)
	assert.deepEqual(h.secretsFile(), pending)
	assert.equal(existsSync(join(h.root, '.install', 'secrets.env.next')), false)
})

test('resumes after a deployment that does not pass: it deploys nothing twice and rechecks', async () => {
	const h = harness({}, { lag: 1000 })
	const failed = await h.run(['--yes'])
	assert.equal(failed.code, 1)
	assert.match(failed.text, /did not pass/)
	const secrets = h.secretsFile()
	h.setLag(0)
	const retry = await h.run(['--yes'])
	assert.equal(retry.code, 0, retry.text)
	assert.equal(deploys(h).length, 1)
	assert.deepEqual(h.secretsFile(), secrets)
})

test('waits through a lagging deployment and passes once it answers', async () => {
	const h = harness({}, { lag: 12 })
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 0, text)
})

test('is idempotent: a second run changes no secret, deploys nothing, and passes', async () => {
	const h = harness()
	await h.run(['--yes'])
	const secrets = h.secretsFile()
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 0, text)
	assert.equal(deploys(h).length, 1)
	assert.deepEqual(h.secretsFile(), secrets)
	assert.match(text, /already done: skipped/)
})

test('--update on this checkout\'s Worker deploys again and keeps its secrets', async () => {
	const h = harness()
	await h.run(['--yes'])
	const secrets = h.secretsFile()
	const { code } = await h.run(['--update'])
	assert.equal(code, 0)
	assert.equal(deploys(h).length, 2)
	assert.equal(deploys(h)[1].args.includes('--secrets-file'), false)
	assert.deepEqual(h.secretsFile(), secrets)
})

test('--rotate sets new secrets through the secrets file, and the old keys stop working', async () => {
	const h = harness()
	await h.run(['--yes'])
	const old = h.secretsFile()
	const { code, text } = await h.run(['--rotate'])
	assert.equal(code, 0, text)
	const fresh = h.secretsFile()
	assert.notEqual(fresh.API_TOKEN, old.API_TOKEN)
	assert.notEqual(fresh.AGENT_TOKEN, old.AGENT_TOKEN)
	assert.deepEqual(h.getWorld().workers['wacli-claudeflare'].secrets, fresh)
	assert.equal(readFileSync(join(h.root, '.install', 'agent-token'), 'utf8'), `${fresh.AGENT_TOKEN}\n`)
	assert.match(text, /signs the owner out/)
})

test('a failed --rotate leaves the working secrets in place and the next run finishes the same rotation', async () => {
	const h = harness()
	await h.run(['--yes'])
	const old = h.secretsFile()
	h.setWorld({ ...h.getWorld(), deployFails: 'transient' })
	assert.equal((await h.run(['--rotate'])).code, 1)
	assert.deepEqual(h.secretsFile(), old)
	const pending = h.secretsFile('secrets.env.next')
	h.setWorld({ ...h.getWorld(), deployFails: null })
	assert.equal((await h.run(['--rotate'])).code, 0)
	assert.deepEqual(h.secretsFile(), pending)
})

test('refuses a secrets file that is not two different secrets, and a state file that is not JSON', async () => {
	const h = harness()
	await h.run(['--yes'])
	writeFileSync(join(h.root, '.install', 'secrets.env'), 'API_TOKEN=short\nAGENT_TOKEN=short\n')
	assert.match((await h.run(['--update'])).text, /does not hold two different secrets/)
	writeFileSync(join(h.root, '.install', 'install.json'), '{')
	assert.match((await h.run(['--update'])).text, /not valid JSON/)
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

test('asks for --url when wrangler\'s output has no address, and takes it', async () => {
	const h = harness({ subdomain: '' })
	const { code, text } = await h.run(['--yes'])
	assert.equal(code, 1)
	assert.match(text, /--url/)
	const again = await h.run(['--yes', '--url', 'https://wacli-claudeflare.acme.workers.dev'])
	assert.equal(again.code, 0, again.text)
})

test('--dry-run prints the plan and reaches nothing: no wrangler call, no network, no file', async () => {
	const h = harness()
	const { code, text } = await h.run(['--dry-run', '--name', 'my-wa', '--mode', 'read-only'], { fetch: async () => assert.fail('dry run used the network') })
	assert.equal(code, 0)
	assert.deepEqual(h.calls(), [])
	assert.equal(existsSync(join(h.root, '.install')), false)
	assert.match(text, /wrangler deploy --name my-wa --var SERVICE_MODE:read-only --secrets-file/)
})

test('--dry-run of an installed checkout says no deploy; --help and a bad flag print the usage', async () => {
	const h = harness()
	await h.run(['--yes'])
	assert.match((await h.run(['--dry-run'])).text, /already deployed: no deploy/)
	assert.match((await h.run(['--help'])).text, /Usage: npm run setup/)
	const bad = await h.run(['--nope'])
	assert.equal(bad.code, 1)
	assert.match(bad.text, /Usage: npm run setup/)
})

test('runs from another working directory, as a script, and --dry-run touches nothing there', () => {
	const elsewhere = mkdtempSync(join(tmpdir(), 'setup-cwd-'))
	const result = spawnSync(process.execPath, [join(REPO, 'scripts', 'setup.mjs'), '--dry-run'], { cwd: elsewhere, encoding: 'utf8' })
	assert.equal(result.status, 0, result.stderr)
	assert.match(result.stdout, /Dry run/)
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
