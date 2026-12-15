// `npm run setup`: installs this service on the signed-in Cloudflare account. AGENTS.md ("Installing") says why the steps run in this order.
// Every wrangler call goes through one function (`spawnWrangler`), and no secret is ever an argument or a line of output.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SECRET_NAMES = ['API_TOKEN', 'AGENT_TOKEN']
const NAME_RULE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/ // a Worker name is a DNS label
const VERIFY_MS = 120_000
const VERIFY_EVERY_MS = 3_000

/** The three deploy settings, with the ranges `src/service-mode.ts`, `src/wa/sync-interval.ts` and `src/wa/budget.ts` accept; outside them the Worker falls back to its default without a word, so the installer refuses instead. */
export const SETTINGS = {
	mode: { var: 'SERVICE_MODE', check: (v) => v === 'read-only' || v === 'read-send', rule: 'read-only or read-send' },
	interval: { var: 'SYNC_INTERVAL_MINUTES', check: (v) => /^[0-9]{1,4}$/.test(v) && v >= 1 && v <= 1440, rule: 'a whole number of minutes from 1 to 1440' },
	budget: { var: 'ROWS_BUDGET', check: (v) => /^[0-9]{1,6}$/.test(v) && v > 2000 && v <= 100_000, rule: 'a whole number from 2001 to 100000' },
}

class Stop extends Error {}
const stop = (message) => new Stop(message)

/** Runs `wrangler` from the checkout and never lets it see a secret in its environment: wrangler lets the process environment override a secrets file. */
export function spawnWrangler(root, env) {
	const scrubbed = Object.fromEntries(Object.entries(env).filter(([key]) => !SECRET_NAMES.includes(key)))
	const PATH = [env.PATH, join(root, 'node_modules', '.bin')].filter(Boolean).join(delimiter) // the checkout's wrangler only when none is first on PATH
	return (args) =>
		new Promise((resolve) => {
			const child = spawn('wrangler', args, { cwd: root, env: { ...scrubbed, PATH }, stdio: ['ignore', 'pipe', 'pipe'] }) // no stdin: wrangler cannot prompt, it declines
			let stdout = ''
			let stderr = ''
			child.stdout.on('data', (chunk) => (stdout += chunk))
			child.stderr.on('data', (chunk) => (stderr += chunk))
			child.on('error', (error) => resolve({ code: 127, stdout: '', stderr: String(error.code ?? 'spawn failed') }))
			child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
		})
}

const HELP = `Usage: npm run setup -- [options]

Installs the service on the Cloudflare account wrangler is signed in to, and prints its address.
Run it again after any failure: it continues. It never replaces a Worker or a secret unless told to.

  --name <worker>     the Worker's name (default: the one saved by an earlier run, else the name in wrangler.jsonc)
  --mode <mode>       read-only (default) or read-send
  --interval <min>    minutes between syncs (default 15)
  --budget <rows>     rows written a day a sync may use (default 70000)
  --update            deploy the current code to the Worker this checkout installed (or one you name), keeping its secrets
  --rotate            make new secrets and set them (signs you out of /ui and retires the agent key)
  --url <address>     the Worker's address, if the installer cannot read it from wrangler's output
  --yes               do not ask for the name
  --dry-run           print what would happen and reach nothing
`

const tail = (text, lines = 15) => text.trim().split('\n').slice(-lines).join('\n')

function parseEnvFile(text) {
	return Object.fromEntries(text.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
}

/** Reads `.install/`: what an earlier run saved. Secrets stay in files; this holds the name, the settings and whether the deploy finished. */
class Home {
	constructor(root) {
		this.dir = join(root, '.install')
		this.secrets = join(this.dir, 'secrets.env')
		this.pending = join(this.dir, 'secrets.env.next') // new secrets that no deploy has accepted yet
		this.agentKey = join(this.dir, 'agent-token')
		this.state = join(this.dir, 'install.json')
	}
	ensure() {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 })
		chmodSync(this.dir, 0o700)
	}
	write(path, text) { // a temporary file with a random name, then a rename: a plain write keeps the mode of an old file
		this.ensure()
		const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
		writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' })
		renameSync(temporary, path)
		chmodSync(path, 0o600)
	}
	read(path) {
		return existsSync(path) ? readFileSync(path, 'utf8') : null
	}
	saved() {
		const text = this.read(this.state)
		try {
			return text === null ? {} : JSON.parse(text)
		} catch {
			throw stop(`${this.state} is not valid JSON. Delete it and run again.`)
		}
	}
}

function validSecrets(values, where) {
	const { API_TOKEN: api, AGENT_TOKEN: agent } = values
	if (!api || !agent || api.length < 32 || agent.length < 32 || api === agent) throw stop(`${where} does not hold two different secrets of 32 characters or more. Delete it and run again (a new install), or run with --rotate.`)
	return { API_TOKEN: api, AGENT_TOKEN: agent }
}

export async function main(argv, overrides = {}) {
	const deps = {
		root: ROOT,
		env: process.env,
		out: (line) => console.log(line),
		fetch: globalThis.fetch,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
		random: () => randomBytes(32).toString('hex'),
		interactive: process.stdin.isTTY && process.stdout.isTTY,
		ask: async () => '',
		...overrides,
	}
	deps.run ??= spawnWrangler(deps.root, deps.env)
	let known = [] // every secret value this run holds, so nothing printed can carry one
	const say = (line) => deps.out(known.reduce((text, secret) => text.split(secret).join('<secret>'), line))
	try {
		return await install(argv, deps, say, (secrets) => (known = secrets))
	} catch (error) {
		if (!(error instanceof Stop)) throw error
		say(`\nStopped: ${error.message}`)
		return 1
	}
}

async function install(argv, deps, say, remember) {
	let args
	try {
		args = parseArgs({ args: argv, options: { name: { type: 'string' }, mode: { type: 'string' }, interval: { type: 'string' }, budget: { type: 'string' }, url: { type: 'string' }, update: { type: 'boolean' }, rotate: { type: 'boolean' }, yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } }, allowPositionals: false }).values
	} catch (error) {
		throw stop(`${error.message}\n\n${HELP}`)
	}
	if (args.help) {
		say(HELP)
		return 0
	}
	const dry = args['dry-run'] === true
	const home = new Home(deps.root)
	const saved = home.saved()
	const step = (n, text) => say(`[${n}/6] ${text}`)
	const run = async (wranglerArgs) => deps.run(wranglerArgs)

	// 1. Prerequisites
	step(1, 'Checking prerequisites')
	const wanted = Number(readFileSync(join(deps.root, '.nvmrc'), 'utf8').trim().split('.')[0])
	if (Number(process.versions.node.split('.')[0]) < wanted) throw stop(`Node ${wanted} or later is needed (this is ${process.versions.node}). Install it from https://nodejs.org or with nvm, then run again.`)
	if (!existsSync(join(deps.root, 'node_modules', 'wrangler'))) throw stop('Dependencies are not installed. Run `npm ci`, then run again.')

	const defaultName = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(join(deps.root, 'wrangler.jsonc'), 'utf8'))?.[1] ?? 'wacli-claudeflare'
	let name = args.name ?? saved.name
	if (name === undefined && deps.interactive && !args.yes && !dry) name = (await deps.ask(`Worker name [${defaultName}]: `)).trim() || undefined
	name ??= defaultName
	if (!NAME_RULE.test(name)) throw stop('The Worker name must be lowercase letters, digits and hyphens, at most 63 characters, not starting or ending with a hyphen.')

	const vars = { ...saved.vars }
	for (const [flag, setting] of Object.entries(SETTINGS)) {
		const value = args[flag]
		if (value === undefined) continue
		if (!setting.check(value)) throw stop(`--${flag} must be ${setting.rule}.`)
		vars[setting.var] = value
	}
	const varArgs = Object.entries(vars).flatMap(([key, value]) => ['--var', `${key}:${value}`])
	const ours = saved.deployed === true && saved.name === name // an earlier run of this installer finished its deploy of this Worker
	const rotate = args.rotate === true
	const update = args.update === true

	if (dry) {
		say(`\nDry run: nothing is written, and nothing reaches Cloudflare. Worker "${name}".`)
		say(`  wrangler whoami --json\n  wrangler deployments list --name ${name} --json   (a Worker that exists is refused unless it is this checkout's, or --update)`)
		say(`  secrets: ${existsSync(home.secrets) ? 'kept' : 'two new random ones, written to .install/secrets.env.next (mode 600), then renamed to .install/secrets.env'}${rotate ? ' (replaced, --rotate)' : ''}`)
		const file = !ours || rotate ? ' --secrets-file .install/secrets.env.next' : ''
		say(`  ${ours && !update && !rotate ? '(already deployed: no deploy)' : `wrangler deploy --name ${name}${varArgs.length ? ' ' + varArgs.join(' ') : ''}${file}`}`)
		say('  then GET /v1/version with each key, /llms.txt, /wa.mjs (and its sha256) and /ui, until they answer')
		return 0
	}

	const who = await run(['whoami', '--json'])
	let accounts
	try {
		accounts = JSON.parse(who.stdout).accounts ?? []
	} catch {
		accounts = null
	}
	if (who.code !== 0 || accounts === null) throw stop('wrangler is not signed in to Cloudflare. Run `npx wrangler login` (a free account is enough), then run again.')
	if (accounts.length > 1 && !deps.env.CLOUDFLARE_ACCOUNT_ID) throw stop('This login reaches more than one Cloudflare account. Set CLOUDFLARE_ACCOUNT_ID to the id of the one to use (`npx wrangler whoami` lists them), then run again.')
	say('  Node, dependencies and the Cloudflare login are fine.')

	// 2. The name must be free
	step(2, `Checking that "${name}" is free`)
	const probe = await run(['deployments', 'list', '--name', name, '--json'])
	const found = probe.code === 0 ? 'exists' : /10007|does not exist|not found/i.test(probe.stdout + probe.stderr) ? 'absent' : 'unknown'
	if (found === 'unknown') throw stop(`Could not tell whether a Worker named "${name}" exists:\n${tail(probe.stdout + probe.stderr)}`)
	if (found === 'exists' && !ours && !update && !rotate) throw stop(`A Worker named "${name}" already exists on this account and this checkout did not install it. Pick another with --name, or pass --update if you mean to replace its code.`)
	if (found === 'absent' && ours) say('  The Worker is gone from the account; installing it again.')
	const exists = found === 'exists'
	say(exists ? '  It exists; this is an update.' : '  It is free.')

	// 3. Secrets
	step(3, 'Secrets')
	const sendSecrets = !exists || rotate // an update keeps the Worker's own
	const pendingText = home.read(home.pending)
	const keptText = home.read(home.secrets)
	const onFile = [pendingText, keptText].flatMap((text) => (text === null ? [] : Object.values(parseEnvFile(text))))
	remember(onFile) // an old secret can be echoed too
	let secrets = null
	if (sendSecrets && pendingText !== null) {
		secrets = validSecrets(parseEnvFile(pendingText), home.pending) // an earlier run made them and no deploy has taken them yet
		say('  Reusing the secrets an earlier run made but did not finish setting.')
	} else if (sendSecrets && !rotate && keptText !== null) {
		secrets = validSecrets(parseEnvFile(keptText), home.secrets)
		say('  The Worker is new; using the secrets already in .install/secrets.env.')
	} else if (sendSecrets) {
		secrets = validSecrets({ API_TOKEN: deps.random(), AGENT_TOKEN: deps.random() }, 'the generator')
		home.write(home.pending, SECRET_NAMES.map((key) => `${key}=${secrets[key]}\n`).join(''))
		say('  Made two new secrets, saved to .install/secrets.env.next until the deploy takes them (mode 600).')
	} else if (keptText !== null) {
		secrets = validSecrets(parseEnvFile(keptText), home.secrets)
		say('  Kept the secrets in .install/secrets.env.')
	} else {
		say('  No local secrets file: keeping what the Worker has. The keys cannot be checked from here.')
	}
	remember([...onFile, ...(secrets ? Object.values(secrets) : [])])
	if (rotate && exists) say('  --rotate: this signs the owner out of /ui and the old agent key stops working.')

	// 4. Deploy
	step(4, ours && !update && !rotate && exists ? 'Deploy (already done: skipped)' : `Deploying "${name}"`)
	let url = args.url ?? saved.url
	if (!(ours && exists && !update && !rotate)) {
		const file = sendSecrets ? (home.read(home.pending) !== null ? home.pending : home.secrets) : null
		const deploy = await run(['deploy', '--name', name, ...varArgs, ...(file ? ['--secrets-file', file] : [])])
		const output = deploy.stdout + deploy.stderr
		if (deploy.code !== 0) {
			const hint = /workers\.dev subdomain/i.test(output)
				? '\nThis account has no workers.dev subdomain yet. Open https://dash.cloudflare.com, choose Workers & Pages, register your subdomain there, then run again.'
				: /required secrets have not been set/i.test(output) ? '\nThe Worker has no secrets. Run again with --rotate to set the ones in .install/secrets.env.' : ''
			throw stop(`wrangler deploy failed:\n${tail(output)}${hint}`)
		}
		url = new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`).exec(output)?.[0] ?? url
		if (file === home.pending) {
			renameSync(home.pending, home.secrets) // the deploy took them: they are now the Worker's
			chmodSync(home.secrets, 0o600)
		}
		home.write(home.state, JSON.stringify({ name, vars, deployed: true, url: url ?? null }, null, 2) + '\n')
		say('  Deployed.')
	}
	if (!url) throw stop('Deployed, but the address was not in wrangler\'s output. Run again with --url https://<name>.<your-subdomain>.workers.dev')
	if (secrets) home.write(home.agentKey, `${secrets.AGENT_TOKEN}\n`) // the file `wa login --token-file` reads

	// 5. Verify
	step(5, `Waiting for ${url} to answer`)
	const problems = await verify(deps, url, secrets, say)
	if (problems.length > 0) throw stop(`The deployment did not pass:\n  ${problems.join('\n  ')}\nRun the setup again to recheck (it deploys nothing twice).`)

	// 6. Done
	step(6, 'Done')
	say(`\nYour service is at ${url}\n`)
	say(`  Pair your phone:  ${url}/ui`)
	say(secrets ? '  The page password is API_TOKEN in .install/secrets.env. Never paste it into a chat.' : '  The page password is the API_TOKEN you set earlier.')
	say(`  Give an agent:    ${url}/llms.txt`)
	if (secrets) say(`  Its key is the one line of .install/agent-token (never paste it into a chat); the agent's own instructions say what to do with it.`)
	say('  Sending is off: the service only reads (SERVICE_MODE read-only).')
	return 0
}

/** Polls until every check passes or the time is up. A deploy is answered by the old and the new version side by side for about a minute (AGENTS.md), so a failing check is retried. */
async function verify(deps, origin, secrets, say) {
	const until = deps.now() + VERIFY_MS
	let problems = []
	for (;;) {
		problems = await checks(deps, origin, secrets)
		if (problems.length === 0) break
		if (deps.now() + VERIFY_EVERY_MS > until) break
		await deps.sleep(VERIFY_EVERY_MS)
	}
	say(problems.length === 0 ? '  /v1/version, the agent key, /ui, /llms.txt and /wa.mjs (with its sha256) all answer as they should.' : '  Not yet.')
	return problems
}

async function checks(deps, origin, secrets) {
	const problems = []
	const get = async (path, token) => {
		try {
			const res = await deps.fetch(origin + path, { headers: token ? { Authorization: `Bearer ${token}` } : {}, redirect: 'manual' })
			return { status: res.status, text: await res.text() }
		} catch {
			return { status: 0, text: '' }
		}
	}
	const llms = await get('/llms.txt')
	const cli = await get('/wa.mjs')
	const ui = await get('/ui')
	if (llms.status !== 200) problems.push(`/llms.txt answered ${llms.status}`)
	if (cli.status !== 200) problems.push(`/wa.mjs answered ${cli.status}`)
	if (ui.status !== 200) problems.push(`/ui answered ${ui.status}`)
	const published = /([0-9a-f]{64})  wa\.mjs/.exec(llms.text)?.[1]
	if (llms.status === 200 && cli.status === 200 && published !== createHash('sha256').update(cli.text).digest('hex')) problems.push('/wa.mjs does not match the sha256 that /llms.txt names')
	if (secrets) {
		const modeOf = async (token) => {
			const res = await get('/v1/version', token)
			try {
				return { status: res.status, mode: JSON.parse(res.text).auth?.mode }
			} catch {
				return { status: res.status, mode: undefined }
			}
		}
		for (const [label, token] of [['the page password', secrets.API_TOKEN], ['the agent key', secrets.AGENT_TOKEN]]) {
			const seen = await modeOf(token)
			if (seen.status !== 200 || seen.mode !== 'split') problems.push(`/v1/version with ${label} answered ${seen.status}, auth mode ${seen.mode ?? 'unreadable'} (want 200, split)`)
		}
		const status = await get('/v1/accounts/default/status', secrets.AGENT_TOKEN)
		if (status.status !== 200) problems.push(`/status with the agent key answered ${status.status} (want 200)`)
		const asApi = await get('/v1/accounts/default/status', secrets.API_TOKEN)
		if (asApi.status !== 401) problems.push(`/status with the page password answered ${asApi.status} (want 401: it must not be an API key)`)
	}
	return problems
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { createInterface } = await import('node:readline/promises')
	const ask = async (question) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout })
		try {
			return await rl.question(question)
		} finally {
			rl.close()
		}
	}
	process.exitCode = await main(process.argv.slice(2), { ask })
}
