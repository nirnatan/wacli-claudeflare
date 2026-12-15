// `npm run setup`: installs this service on the signed-in Cloudflare account. AGENTS.md ("Installing") says why the steps run in this order.
// Every wrangler call goes through one function (`spawnWrangler`), and no secret is ever an argument or a line of output.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SECRET_NAMES = ['API_TOKEN', 'AGENT_TOKEN']
const NAME_RULE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/ // a Worker name is a DNS label
const HOST_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/ // the rule src/public.ts holds a host to before llms.txt writes it
const MISSING_WORKER = /\[code: 10007\]/ // what wrangler's renderError appends when the script does not exist
const SHORTEST_REDACTED = 16
const VERIFY_MS = 120_000
const VERIFY_EVERY_MS = 3_000

/** The three deploy settings, with the ranges `src/service-mode.ts`, `src/wa/sync-interval.ts` and `src/wa/budget.ts` accept; outside them the Worker falls back to its default without a word, so the installer refuses instead. */
export const SETTINGS = {
	mode: { var: 'SERVICE_MODE', check: (v) => v === 'read-only' || v === 'read-send', rule: 'read-only or read-send' },
	interval: { var: 'SYNC_INTERVAL_MINUTES', check: (v) => /^[0-9]{1,4}$/.test(v) && v >= 1 && v <= 1440, rule: 'a whole number of minutes from 1 to 1440' },
	budget: { var: 'ROWS_BUDGET', check: (v) => /^[0-9]{1,6}$/.test(v) && v > 2000 && v <= 100_000, rule: 'a whole number from 2001 to 100000' },
}

export const DECISIONS = {
	'free ours - -': { secrets: 'carry' },
	'free ours update -': { secrets: 'carry' },
	'free ours - rotate': { secrets: 'new' },
	'free ours update rotate': { secrets: 'new' },
	'free theirs - -': { secrets: 'carry' },
	'free theirs - rotate': { secrets: 'new' },
	'free theirs update -': { refuse: 'update-missing' },
	'free theirs update rotate': { refuse: 'update-missing' },
	'taken ours - -': { secrets: 'carry', onlyIfNeeded: true },
	'taken ours update -': { secrets: 'carry' },
	'taken ours - rotate': { secrets: 'new' },
	'taken ours update rotate': { secrets: 'new' },
	'taken theirs - -': { refuse: 'taken' },
	'taken theirs - rotate': { refuse: 'rotate-theirs' },
	'taken theirs update -': { secrets: 'carry', confirm: 'its code (its secrets are kept, and this checkout will not hold them)' },
	'taken theirs update rotate': { secrets: 'new', confirm: 'its code and its two secrets (API_TOKEN and AGENT_TOKEN)' },
}

export const decide = ({ exists, ours, update, rotate }) => DECISIONS[`${exists ? 'taken' : 'free'} ${ours ? 'ours' : 'theirs'} ${update ? 'update' : '-'} ${rotate ? 'rotate' : '-'}`]

class Stop extends Error {}
const stop = (message) => new Stop(message)

/** Runs `wrangler` from the checkout and never lets it see a secret in its environment: wrangler lets the process environment override a secrets file. */
export function spawnWrangler(root, env) {
	const scrubbed = Object.fromEntries(Object.entries(env).filter(([key]) => !SECRET_NAMES.includes(key) && key !== 'WRANGLER_LOG')) // a debug log can hold the upload, secrets included
	const PATH = [env.PATH, join(root, 'node_modules', '.bin')].filter(Boolean).join(delimiter) // the checkout's wrangler only when none is first on PATH
	return (args) =>
		new Promise((resolve) => {
			const child = spawn('wrangler', args, { cwd: root, env: { ...scrubbed, WRANGLER_LOG_SANITIZE: 'true', PATH }, stdio: ['ignore', 'pipe', 'pipe'] }) // no stdin: wrangler cannot prompt, it declines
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
Run it again after a failure: it sends the same secrets again and checks again until the Worker and .install/ agree.
It never replaces a Worker this checkout did not install unless you pass --update and confirm, and never makes new secrets unless you pass --rotate.

  --name <worker>     the Worker's name (default: the one this checkout installed, else the name in wrangler.jsonc)
  --mode <mode>       read-only (default) or read-send
  --interval <min>    minutes between syncs (default 15)
  --budget <rows>     rows written a day a sync may use (default 70000)
  --update            deploy the current code to an existing Worker, keeping its secrets; for a Worker this checkout did not install, asks first
  --rotate            make two new secrets and set them (signs you out of /ui and retires the agent key); with --update, also for a Worker this checkout did not install
  --url <address>     the Worker's https address, if wrangler's output does not show it; the keys are sent there only after you confirm its host
  --yes               confirm without asking; required when there is no terminal (an AI agent, CI)
  --dry-run           print what would happen and reach nothing
`

const tail = (text, lines = 15) => text.trim().split('\n').slice(-lines).join('\n')

function parseEnvFile(text) {
	return Object.fromEntries(text.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
}

/** An https origin with a plain host name and nothing after it, or null. */
export function keyOrigin(text) {
	let url
	try {
		url = new URL(text)
	} catch {
		return null
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash || text.endsWith('?') || text.endsWith('#')) return null
	return HOST_NAME.test(url.hostname) ? url.origin : null
}

/** `.install/`: what an earlier run saved. Secrets stay in files; `install.json` holds the name, the account, the settings and whether a run finished. */
class Home {
	constructor(root) {
		this.dir = join(root, '.install')
		this.secrets = join(this.dir, 'secrets.env') // the pair the Worker holds
		this.pending = join(this.dir, 'secrets.env.next') // a pair sent, or about to be, that no check has passed yet
		this.agentKey = join(this.dir, 'agent-token')
		this.state = join(this.dir, 'install.json')
		this.lock = join(this.dir, 'lock')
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
			return text === null ? null : JSON.parse(text)
		} catch {
			throw stop(`${this.state} is not valid JSON. Move it away and run again; the next run treats the Worker as one this checkout did not install.`)
		}
	}
	record(record) {
		this.write(this.state, JSON.stringify(record, null, 2) + '\n')
	}
	acquire() {
		this.ensure()
		try {
			writeFileSync(this.lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
		} catch (error) {
			if (error.code !== 'EEXIST') throw error
			throw stop(`Another run of the setup holds ${this.lock}. Wait for it to end. If none is running (a run that was killed leaves the file behind), delete that file and run again.`)
		}
	}
	release() {
		rmSync(this.lock, { force: true })
		try {
			rmdirSync(this.dir) // only when empty: a refused run leaves no folder behind
		} catch {}
	}
}

function validSecrets(values, where) {
	const { API_TOKEN: api, AGENT_TOKEN: agent } = values
	if (!api || !agent || api.length < 32 || agent.length < 32 || api === agent) throw stop(`${where} does not hold two different secrets of 32 characters or more. Move it away and run again with --rotate to make a new pair.`)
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
	const remember = (values) => (known = [...new Set([...known, ...values])].filter((value) => value.length >= SHORTEST_REDACTED))
	try {
		return await install(argv, deps, say, remember)
	} catch (error) {
		if (!(error instanceof Stop)) throw error
		say(`\nStopped: ${error.message}`)
		return 1
	}
}

function readArgs(argv) {
	try {
		return parseArgs({ args: argv, options: { name: { type: 'string' }, mode: { type: 'string' }, interval: { type: 'string' }, budget: { type: 'string' }, url: { type: 'string' }, update: { type: 'boolean' }, rotate: { type: 'boolean' }, yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } }, allowPositionals: false }).values
	} catch (error) {
		throw stop(`${error.message}\n\n${HELP}`)
	}
}

function configDefaults(root) {
	const vars = /"vars"\s*:\s*(\{[^}]*\})/.exec(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'))?.[1]
	const parsed = vars ? JSON.parse(vars) : {}
	const defaults = Object.fromEntries(Object.values(SETTINGS).map((setting) => [setting.var, parsed[setting.var]]))
	if (Object.values(SETTINGS).some((setting) => !setting.check(defaults[setting.var] ?? ''))) throw stop('wrangler.jsonc does not hold valid defaults for SERVICE_MODE, SYNC_INTERVAL_MINUTES and ROWS_BUDGET in its top-level "vars".')
	return defaults
}

const shownVars = (vars) => Object.entries(vars).map(([key, value]) => `${key}=${value}`).join(', ')

async function install(argv, deps, say, remember) {
	const args = readArgs(argv)
	if (args.help) {
		say(HELP)
		return 0
	}
	const dry = args['dry-run'] === true
	if (!dry && !deps.interactive && !args.yes) throw stop('There is no terminal to confirm at (an AI agent or CI runs this). Run again with --yes: the setup then prints the account and the Worker name it will use before it deploys, and asks nothing.')
	const home = new Home(deps.root)
	if (dry) return dryRun(args, deps, home, say)
	home.acquire()
	try {
		return await installLocked(args, deps, home, say, remember)
	} finally {
		home.release()
	}
}

function dryRun(args, deps, home, say) {
	const saved = home.saved()
	const name = args.name ?? saved?.name ?? /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(join(deps.root, 'wrangler.jsonc'), 'utf8'))?.[1]
	const vars = { ...configDefaults(deps.root), ...saved?.vars }
	for (const [flag, setting] of Object.entries(SETTINGS)) if (args[flag] !== undefined) vars[setting.var] = args[flag]
	say(`\nDry run: nothing is written, and nothing reaches Cloudflare. Worker "${name}", settings ${shownVars(vars)}.`)
	say(`  wrangler whoami --json`)
	say(`  wrangler deployments list --name ${name} --json   (a Worker that exists is refused unless this checkout installed it, or you pass --update and confirm)`)
	say(`  secrets: ${existsSync(home.pending) ? 'the pending pair in .install/secrets.env.next, sent again' : args.rotate ? 'two new random ones, written to .install/secrets.env.next' : existsSync(home.secrets) ? 'the pair in .install/secrets.env, sent only if the Worker lacks it' : 'two new random ones, written to .install/secrets.env.next'}`)
	say(`  wrangler deploy --name ${name} ${Object.entries(vars).map(([key, value]) => `--var ${key}:${value}`).join(' ')} [--secrets-file .install/secrets.env.next]   (skipped when this checkout's install is already done and nothing changed)`)
	say('  then GET /v1/version with each key, /status, /llms.txt, /wa.mjs (and its sha256) and /ui, until they answer; only then .install/secrets.env.next becomes .install/secrets.env')
	return 0
}

async function installLocked(args, deps, home, say, remember) {
	const saved = home.saved()
	const step = (n, text) => say(`[${n}/6] ${text}`)
	const run = async (wranglerArgs) => deps.run(wranglerArgs)

	// 1. Prerequisites
	step(1, 'Checking prerequisites')
	const wanted = Number(readFileSync(join(deps.root, '.nvmrc'), 'utf8').trim().split('.')[0])
	if (Number(process.versions.node.split('.')[0]) < wanted) throw stop(`Node ${wanted} or later is needed (this is ${process.versions.node}). Install it from https://nodejs.org or with nvm, then run again.`)
	if (!existsSync(join(deps.root, 'node_modules', 'wrangler'))) throw stop('Dependencies are not installed. Run `npm ci`, then run again.')
	const defaults = configDefaults(deps.root)

	const defaultName = /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(join(deps.root, 'wrangler.jsonc'), 'utf8'))?.[1] ?? 'wacli-claudeflare'
	let name = args.name ?? saved?.name
	if (name === undefined && deps.interactive && !args.yes) name = (await deps.ask(`Worker name [${defaultName}]: `)).trim() || undefined
	name ??= defaultName
	if (!NAME_RULE.test(name)) throw stop('The Worker name must be lowercase letters, digits and hyphens, at most 63 characters, not starting or ending with a hyphen.')
	const urlArg = args.url === undefined ? null : keyOrigin(args.url)
	if (args.url !== undefined && urlArg === null) throw stop('--url must be an https address with a plain host name and nothing after it, such as https://<name>.<your-subdomain>.workers.dev')
	for (const [flag, setting] of Object.entries(SETTINGS)) if (args[flag] !== undefined && !setting.check(args[flag])) throw stop(`--${flag} must be ${setting.rule}.`)

	const who = await run(['whoami', '--json'])
	let accounts
	try {
		accounts = JSON.parse(who.stdout).accounts ?? []
	} catch {
		accounts = null
	}
	if (who.code !== 0 || accounts === null) throw stop('wrangler is not signed in to Cloudflare. Run `npx wrangler login` (a free account is enough), then run again.')
	if (accounts.length > 1 && !deps.env.CLOUDFLARE_ACCOUNT_ID) throw stop('This login reaches more than one Cloudflare account. Set CLOUDFLARE_ACCOUNT_ID to the id of the one to use (`npx wrangler whoami` lists them), then run again.')
	const account = deps.env.CLOUDFLARE_ACCOUNT_ID ?? accounts[0]?.id
	if (!account) throw stop('This login reaches no Cloudflare account. Check `npx wrangler whoami`, then run again.')
	const accountName = accounts.find((entry) => entry.id === account)?.name
	if (saved && (saved.name !== name || saved.account !== account)) throw stop(`This checkout holds the install of "${saved.name}"${saved.account === account ? '' : ' on another Cloudflare account'}, and one checkout holds one install. Use another clone for "${name}", or run without --name to continue with "${saved.name}".`)
	const ours = saved !== null
	say('  Node, dependencies and the Cloudflare login are fine.')

	// 2. Is the name taken?
	step(2, `Checking whether "${name}" exists on account ${accountName ? `"${accountName}" (${account})` : account}`)
	const probe = await run(['deployments', 'list', '--name', name, '--json'])
	if (probe.code !== 0 && !MISSING_WORKER.test(probe.stdout + probe.stderr)) throw stop(`Could not tell whether a Worker named "${name}" exists, so nothing was deployed:\n${tail(probe.stdout + probe.stderr)}\nCheck your network and that \`npx wrangler whoami\` works with this account, then run again.`)
	const exists = probe.code === 0
	const rotate = args.rotate === true
	const update = args.update === true
	const decision = decide({ exists, ours, update, rotate })
	if (decision.refuse === 'taken') throw stop(`A Worker named "${name}" already exists on this account and this checkout did not install it. Pick another name with --name, or pass --update to replace its code.`)
	if (decision.refuse === 'rotate-theirs') throw stop(`--rotate replaces the secrets only of a Worker this checkout installed, and this checkout did not install "${name}". Pass --update --rotate to replace its code and its two secrets.`)
	if (decision.refuse === 'update-missing') throw stop(`There is no Worker named "${name}" on this account to update. Check the name and the account, or run without --update to install it.`)
	if (!exists && ours && saved.done) say('  The Worker is gone from the account; installing it again.')
	say(exists ? (ours ? '  It exists, and this checkout installed it.' : '  It exists, and this checkout did not install it.') : '  It is free.')

	const vars = { ...defaults, ...saved?.vars }
	for (const [flag, setting] of Object.entries(SETTINGS)) if (args[flag] !== undefined) vars[setting.var] = args[flag]
	const changed = ours && saved.vars ? Object.keys(vars).filter((key) => saved.vars[key] !== vars[key]) : []

	const pendingText = home.read(home.pending)
	const keptText = home.read(home.secrets)
	if (pendingText !== null && exists && !ours) throw stop(`.install/secrets.env.next is left from an install this checkout no longer records, and "${name}" was not installed from here. Move that file away, then run again.`)
	const onFile = [pendingText, keptText].flatMap((text) => (text === null ? [] : Object.values(parseEnvFile(text))))
	remember(onFile) // an old secret can be echoed too
	const needed = !decision.onlyIfNeeded || pendingText !== null || saved.done !== true || changed.length > 0

	const reasons = []
	if (decision.confirm && needed) reasons.push(`This replaces ${decision.confirm} of the existing Worker "${name}" on account ${account}, and sets ${shownVars(vars)} (its current values are not known here).`)
	if (changed.length > 0) reasons.push(`This changes ${changed.map((key) => `${key} from ${saved.vars[key]} to ${vars[key]}`).join(', ')}.`)
	if (urlArg) reasons.push(`The two keys will be sent to ${new URL(urlArg).host} to check them${needed ? ', unless wrangler\'s output names the Worker\'s address' : ''}.`)
	if (reasons.length > 0) {
		for (const reason of reasons) say(`  ${reason}`)
		if (!args.yes && (await deps.ask(`  Type the Worker name (${name}) to go on: `)).trim() !== name) throw stop('Not confirmed. Nothing was changed.')
	}

	// 3. Secrets
	step(3, 'Secrets')
	let file = null
	if (!needed) {
		say(keptText !== null ? '  Kept the secrets in .install/secrets.env.' : '  No local secrets file: the Worker keeps what it has.')
	} else if (pendingText !== null) {
		file = home.pending
		say('  Sending again the pair an earlier run made and no check has passed yet (.install/secrets.env.next).')
	} else if (decision.secrets === 'new' || (keptText === null && !exists)) {
		const fresh = validSecrets({ API_TOKEN: deps.random(), AGENT_TOKEN: deps.random() }, 'the generator')
		home.write(home.pending, SECRET_NAMES.map((key) => `${key}=${fresh[key]}\n`).join(''))
		remember(Object.values(fresh))
		file = home.pending
		say('  Made two new secrets, saved to .install/secrets.env.next (mode 600) until a check with them passes.')
	} else if (keptText !== null && (!exists || saved?.done !== true)) {
		file = home.secrets
		say('  Sending the pair in .install/secrets.env, which the Worker may not hold yet.')
	} else {
		say(keptText !== null ? '  Kept the secrets in .install/secrets.env.' : '  No local secrets file: the Worker keeps what it has, and the keys cannot be checked from here.')
	}
	const secrets = file !== null ? validSecrets(parseEnvFile(home.read(file)), file) : keptText !== null && ours ? validSecrets(parseEnvFile(keptText), home.secrets) : null
	if (file === home.pending && exists && keptText !== null) say('  New secrets: once deployed, the owner is signed out of /ui and the old agent key stops working.')

	// 4. Deploy
	let url = null
	if (!needed) {
		step(4, 'Deploy (already done: skipped)')
	} else {
		step(4, `Deploying "${name}" to account ${accountName ? `"${accountName}" (${account})` : account} with ${shownVars(vars)}`)
		home.record({ name, account, vars, done: false }) // before the deploy: a deploy Cloudflare took but wrangler reported as failed is still this checkout's
		const deploy = await run(['deploy', '--name', name, ...Object.entries(vars).flatMap(([key, value]) => ['--var', `${key}:${value}`]), ...(file ? ['--secrets-file', file] : [])])
		const output = deploy.stdout + deploy.stderr
		if (deploy.code !== 0) {
			const hint = /workers\.dev subdomain/i.test(output)
				? '\nThis account has no workers.dev subdomain yet. Open https://dash.cloudflare.com, choose Workers & Pages, register your subdomain there, then run again.'
				: /required secrets have not been set/i.test(output) ? '\nThe Worker holds none of the required secrets. Run again with --rotate to make two new ones and set them.' : ''
			throw stop(`wrangler deploy failed:\n${tail(output)}${hint}\nRun the setup again: it deploys again${file ? ' with the same secrets' : ''}, whether or not Cloudflare took this one.`)
		}
		url = new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`).exec(output)?.[0] ?? null
		say('  Deployed.')
	}

	// 5. Verify
	const again = needed ? `deploys again${file ? ' with the same secrets' : ''} and checks` : 'checks'
	const fromFile = !needed && saved?.url ? keyOrigin(saved.url) : null // never trusted with the keys unless confirmed at a terminal
	let keysTo = url ?? urlArg
	if (!keysTo && fromFile && secrets && deps.interactive && !args.yes) {
		const host = new URL(fromFile).host
		if ((await deps.ask(`  Send the two keys to ${host} (from .install/install.json) to check them? Type the host to go on: `)).trim() === host) keysTo = fromFile
	}
	const origin = keysTo ?? fromFile
	if (!origin) throw stop(`${needed ? 'The address was not in wrangler\'s output' : '.install/install.json holds no https address'}. Run again with --url https://${name}.<your-subdomain>.workers.dev (the Workers & Pages page of the dashboard shows it): it ${again} there.`)
	step(5, `Waiting for ${origin} to answer`)
	const checked = keysTo ? secrets : null
	const problems = await verify(deps, origin, checked, say)
	if (problems.length > 0) throw stop(`The deployment did not pass:\n  ${problems.join('\n  ')}\nRun the setup again: it ${again} again.${!needed && checked ? ' If the keys keep failing, the Worker holds other secrets: run with --rotate to set a pair this checkout holds.' : ''}`)

	if (file === home.pending) {
		home.write(home.agentKey, `${secrets.AGENT_TOKEN}\n`) // the file `wa login --token-file` reads
		renameSync(home.pending, home.secrets) // a check passed with them: they are the Worker's now
		chmodSync(home.secrets, 0o600)
	} else if (secrets && checked) home.write(home.agentKey, `${secrets.AGENT_TOKEN}\n`)
	home.record({ name, account, vars, done: true, url: origin })

	// 6. Done
	step(6, 'Done')
	say(`\nYour service is at ${origin}\n`)
	say(`  Pair your phone:  ${origin}/ui`)
	say(secrets ? '  The page password is API_TOKEN in .install/secrets.env. Never paste it into a chat.' : '  This checkout does not hold the page password: it is the API_TOKEN the Worker had before. Run again with --rotate to make a pair this checkout holds.')
	say(`  Give an agent:    ${origin}/llms.txt`)
	if (secrets) say('  Its key is the one line of .install/agent-token (never paste it into a chat); the agent\'s own instructions say what to do with it.')
	if (secrets && !checked) say(`  The keys were not checked: the address comes from .install/install.json. To check them, run again at a terminal, or with --url ${origin}.`)
	say(vars.SERVICE_MODE === 'read-send'
		? '  Sending is allowed (SERVICE_MODE read-send): a command that sends may run, though none exists yet and no key can call one.'
		: '  Sending is off: the service only reads (SERVICE_MODE read-only).')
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
	say(problems.length > 0 ? '  Not yet.' : secrets ? '  /v1/version, the agent key, /ui, /llms.txt and /wa.mjs (with its sha256) all answer as they should.' : '  /ui, /llms.txt and /wa.mjs (with its sha256) answer as they should.')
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
