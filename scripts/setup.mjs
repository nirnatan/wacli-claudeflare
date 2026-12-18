// `pnpm run setup`: installs this service on the signed-in Cloudflare account. AGENTS.md ("Installing") has the rules and why.
// Every wrangler call goes through one function (`spawnWrangler`), and no secret is ever an argument or a line of output.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { delimiter, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SECRET_NAMES = ['API_TOKEN', 'AGENT_TOKEN']
const PAIR_FILES = ['secrets.env', 'secrets.env.next', 'agent-token']
const NAME_RULE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/ // a Worker name is a DNS label
const HOST_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/ // the rule src/public.ts holds a host to before llms.txt writes it
const FREE = /\[code: (?:10007|10090)\]/ // the codes wrangler's isWorkerNotFoundError accepts, as its renderError prints them
const STRICT_STOP = /Aborting the upload operation because of conflicts/ // getDeployConfirmFunction in wrangler's cli.js, with --strict and no terminal
/**
 * wrangler's rules for "an AI agent runs this" (`providers` in its cli.js, type "agent"), one per row: every condition holds, a name that is set or
 * [name, value]. A test checks them against wrangler's source. wrangler's environment loses the first name of each row, because an agent's deploy
 * registers a workers.dev subdomain on its own; and a confirmation that needs a person is refused while any row, or CI, holds.
 */
export const AGENT_RULES = [
	['OPENCODE'], ['OPENCODE_BIN_PATH'], ['OPENCODE_SERVER'], ['OPENCODE_APP_INFO'], ['OPENCODE_MODES'], [['USER', 'swebot'], ['HOME', '/home/jules']], ['CLAUDECODE'],
	['CURSOR_TRACE_ID', ['PAGER', 'head -n 10000 | cat']], ['ANTIGRAVITY_AGENT'], ['ANTIGRAVITY_PROJECT_ID'], [['GEMINI_CLI', '1']], ['CODEX_THREAD_ID'], ['REPL_ID'],
	['AIDER_API_KEY'], ['npm_config_yes', ['SHELL', '/bin/jsh']], [['TERM_PROGRAM', 'zed'], ['PAGER', 'cat']], ['CODEIUM_EDITOR_APP_ROOT'], [['CRUSH', '1']],
	[['AGENT', 'crush']], [['AI_AGENT', 'crush']], ['AMP_CURRENT_THREAD_ID'], [['AGENT', 'amp']], [['AUGMENT_AGENT', '1']], [['QWEN_CODE', '1']],
	[['TERM_PROGRAM', 'vscode'], ['GIT_PAGER', 'cat']], [['PI_CODING_AGENT', 'true']],
]
const nameOf = (condition) => (typeof condition === 'string' ? condition : condition[0])
const AGENT_ENV = new Set(AGENT_RULES.map((rule) => nameOf(rule[0])))
const holds = (env, condition) => (typeof condition === 'string' ? Boolean(env[condition]) : Boolean(env[condition[0]]) && env[condition[0]] === condition[1]) // wrangler's checkEnvVar
/** The variable that shows an agent or CI runs this, or null. A terminal an agent drives cannot be told from a person's, so this is the only sign. */
export const agentSign = (env) => (env.CI ? 'CI' : AGENT_RULES.find((rule) => rule.every((condition) => holds(env, condition)))?.map(nameOf).join(' and ') ?? null)
const SHORTEST_REDACTED = 16
const VERIFY_MS = 120_000
const VERIFY_EVERY_MS = 3_000

/** The three deploy settings, with the ranges `src/service-mode.ts`, `src/wa/sync-interval.ts` and `src/wa/budget.ts` accept; outside them the Worker falls back to its default without a word, so the installer refuses instead. */
export const SETTINGS = {
	mode: { var: 'SERVICE_MODE', check: (v) => v === 'read-only' || v === 'read-send', rule: 'read-only or read-send' },
	interval: { var: 'SYNC_INTERVAL_MINUTES', check: (v) => /^[0-9]{1,4}$/.test(v) && v >= 1 && v <= 1440, rule: 'a whole number of minutes from 1 to 1440' },
	budget: { var: 'ROWS_BUDGET', check: (v) => /^[0-9]{1,6}$/.test(v) && v > 2000 && v <= 100_000, rule: 'a whole number from 2001 to 100000' },
}

/** A refusal or a failure, with the command that is the way forward: `first` is what a person does before it, `terminal` that it needs a person. */
class Stop extends Error {
	constructor(message, next) {
		super(message)
		this.next = next
	}
}
const stop = (message, next) => new Stop(message, next)

/**
 * What wrangler's process sees: never a secret (wrangler lets the environment override a secrets file), never a debug log (it can print the upload),
 * never a sign that an agent runs it, and, once the setup has chosen one, the account: wrangler takes CLOUDFLARE_ACCOUNT_ID before its cached
 * selection (`getActiveAccountId` in its cli.js), and only wrangler.jsonc's account_id before that, which the setup refuses unless it agrees.
 */
export function childEnv(root, env, account) {
	const PATH = [env.PATH, join(root, 'node_modules', '.bin')].filter(Boolean).join(delimiter) // the checkout's wrangler only when none is first on PATH
	const kept = Object.entries(env).filter(([key]) => !SECRET_NAMES.includes(key) && !AGENT_ENV.has(key) && key !== 'WRANGLER_LOG' && key !== 'WRANGLER_CI_OVERRIDE_NAME') // the last renames the Worker a deploy goes to
	return { ...Object.fromEntries(kept), WRANGLER_LOG_SANITIZE: 'true', PATH, ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}) }
}

export function spawnWrangler(root, env) {
	return (args, account) =>
		new Promise((resolve) => {
			const child = spawn('wrangler', args, { cwd: root, env: childEnv(root, env, account), stdio: ['ignore', 'pipe', 'pipe'] }) // no stdin: wrangler cannot prompt, and says yes to its own deploy warnings unless --strict
			let stdout = ''
			let stderr = ''
			child.stdout.on('data', (chunk) => (stdout += chunk))
			child.stderr.on('data', (chunk) => (stderr += chunk))
			child.on('error', (error) => resolve({ code: 127, stdout: '', stderr: String(error.code ?? 'spawn failed') }))
			child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
		})
}

/** A question at the terminal. Ctrl-C, Ctrl-D and the end of input close readline, which alone leaves the question pending forever; here they end it with a refusal, so the run releases its lock. */
export function terminalAsk(input, output) {
	return async (question) => {
		const rl = createInterface({ input, output })
		const ended = new AbortController()
		rl.on('close', () => ended.abort())
		try {
			return await rl.question(question, { signal: ended.signal })
		} catch {
			throw stop('No answer was given. Nothing was changed.')
		} finally {
			rl.close()
		}
	}
}

const HELP = `Usage: pnpm run setup [options]

Installs the service on the Cloudflare account wrangler is signed in to, and prints its address.
It deploys only to a name that is free or to a Worker this checkout owns (.install/install.json names it). It never deploys over any other Worker.
Run it again after a failure: it sends the same secrets again and checks again.
Typing a Worker's name confirms an adoption or a rotate of an adopted Worker; it does not prove a person typed it, so those are refused
wherever an AI agent or CI shows in the environment (wrangler's own signs of an agent, or CI).

  --name <worker>     the Worker's name (default: the one this checkout owns, else the name in wrangler.jsonc)
  --mode <mode>       read-only (default) or read-send
  --interval <min>    minutes between syncs (default 15)
  --budget <rows>     rows written a day a sync may use (default 70000)
  --update            deploy the current code to the Worker this checkout owns, keeping its secrets
  --rotate            make two new secrets and set them (signs you out of /ui, resets a page password or Cloudflare sign-in changed on the pages, and retires the agent key)
  --adopt             record an existing Worker as this checkout's, deploying nothing; you type its name in your own terminal
  --url <address>     where to run the public checks when no address is known; the keys are never sent there
  --yes               confirm without asking; required when there is no terminal (an AI agent, CI); never adopts or rotates an adopted Worker
  --dry-run           print what would happen and reach nothing
`

const tail = (text, lines = 15) => text.trim().split('\n').slice(-lines).join('\n')
const parseEnvFile = (text) => Object.fromEntries(text.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
const shownVars = (vars) => Object.entries(vars).map(([key, value]) => `${key}=${value}`).join(', ')

/** An https origin with a plain host name and nothing after it, or null. */
export function httpsOrigin(text) {
	let url
	try {
		url = new URL(text)
	} catch {
		return null
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash || text.endsWith('?') || text.endsWith('#')) return null
	return HOST_NAME.test(url.hostname) ? url.origin : null
}

/** The only address the keys go to: the form wrangler prints for this Worker's workers.dev route (`subdomainDeploy` in its cli.js). A custom domain is not supported. */
export const workerOrigin = (name, text) => (typeof text === 'string' && new RegExp(`^https://${name}\\.[a-z0-9-]+\\.workers\\.dev$`).test(text) ? text : null)
const printedOrigin = (name, output) => workerOrigin(name, new RegExp(`^\\s*(https://${name}\\.[a-z0-9-]+\\.workers\\.dev)\\s*$`, 'm').exec(output)?.[1])
const labelOf = (name, origin) => origin.slice(`https://${name}.`.length, -'.workers.dev'.length)
const tagOf = (id) => `setup-${id}` // the --tag every deploy of this install carries; wrangler's `versions list --json` shows it as annotations["workers/tag"]

/** A record this setup wrote, or null: anything else is malformed. */
export function parseRecord(text) {
	let value
	try {
		value = JSON.parse(text)
	} catch {
		return null
	}
	const ok = typeof value === 'object' && value !== null && !Array.isArray(value) && typeof value.name === 'string' && NAME_RULE.test(value.name) && typeof value.account === 'string' && value.account !== ''
		&& typeof value.holdsKeys === 'boolean' && typeof value.done === 'boolean' && typeof value.known === 'boolean' && typeof value.id === 'string' && /^[0-9a-f]{16}$/.test(value.id)
		&& (value.label === null ? value.url === null : typeof value.label === 'string' && /^[a-z0-9-]+$/.test(value.label) && (value.url === null || value.url === `https://${value.name}.${value.label}.workers.dev`))
		&& typeof value.vars === 'object' && value.vars !== null && Object.values(SETTINGS).every((setting) => typeof value.vars[setting.var] === 'string' && setting.check(value.vars[setting.var]))
	return ok ? value : null
}

/** `.install/`: the record is the one fact of ownership; the secrets stay in files. */
const running = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error.code === 'EPERM' // it runs as another user
	}
}

class Home {
	constructor(root, step) {
		this.dir = join(root, '.install')
		this.secrets = join(this.dir, 'secrets.env') // the pair the Worker holds
		this.pending = join(this.dir, 'secrets.env.next') // a pair made, not yet deployed with a success
		this.agentKey = join(this.dir, 'agent-token')
		this.state = join(this.dir, 'install.json')
		this.lock = join(this.dir, 'lock')
		this.step = step // a test stops the run here, as a kill would
	}
	/** Refuses a folder or file another user owns or a link, and puts back the modes an earlier run set. */
	inspect(next) {
		if (!existsSync(this.dir)) return
		const uid = process.getuid?.()
		const check = (path, stat, kind) => {
			if (stat.isSymbolicLink() || !(kind === 'dir' ? stat.isDirectory() : stat.isFile()) || (uid !== undefined && stat.uid !== uid)) throw stop(`${path} is not a ${kind === 'dir' ? 'folder' : 'file'} of yours that this setup wrote (another user's, a link, or another kind). Nothing was changed.`, { ...next, first: `move ${path} away` })
		}
		check(this.dir, lstatSync(this.dir), 'dir')
		chmodSync(this.dir, 0o700)
		for (const entry of readdirSync(this.dir)) {
			const path = join(this.dir, entry)
			check(path, lstatSync(path), 'file')
			chmodSync(path, 0o600)
		}
	}
	write(path, text) { // a temporary file with a random name, then a rename: a plain write keeps the mode of an old file
		mkdirSync(this.dir, { recursive: true, mode: 0o700 })
		const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
		writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' })
		renameSync(temporary, path)
		this.step()
	}
	read(path) {
		return existsSync(path) ? readFileSync(path, 'utf8') : null
	}
	record(next) {
		const text = this.read(this.state)
		if (text === null) return null
		const record = parseRecord(text)
		if (record === null) throw stop(`${this.state} is not a record this setup wrote. Nothing was changed.`, { ...next, first: `move ${this.state} away (without it this checkout owns no Worker, so the next run deploys only to a free name)` })
		return record
	}
	saveRecord(record) {
		this.write(this.state, JSON.stringify(record, null, 2) + '\n')
	}
	promote() {
		renameSync(this.pending, this.secrets)
		this.step()
	}
	/** Moves a pair no record explains out of the way, never deleting it: it may be the only copy of a password. */
	setAside(say) {
		const suffix = randomBytes(4).toString('hex')
		for (const file of PAIR_FILES.filter((name) => existsSync(join(this.dir, name)))) {
			renameSync(join(this.dir, file), join(this.dir, `${file}.unused-${suffix}`))
			say(`  Moved .install/${file}, which no record explains, to .install/${file}.unused-${suffix}. It is never sent.`)
		}
	}
	/** The lock holds the pid of the run that took it; one whose process is gone (a kill -9, a crash) is removed, and the run says so. */
	acquire(next, say) {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 })
		for (let attempt = 0; ; attempt++) {
			try {
				return writeFileSync(this.lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
			} catch (error) {
				if (error.code !== 'EEXIST') throw error
			}
			const pid = Number(/^([1-9][0-9]*)\n$/.exec(this.read(this.lock) ?? '')?.[1])
			if (attempt > 0 || !pid || running(pid)) throw stop(`Another run of the setup holds ${this.lock}${pid ? ` (process ${pid})` : ''}. Wait for it to end.`, { ...next, first: `if none is running, delete ${this.lock}` })
			rmSync(this.lock, { force: true })
			say(`  Removed ${this.lock}: the run that left it (process ${pid}) is no longer running.`)
		}
	}
	release() {
		rmSync(this.lock, { force: true })
		try {
			rmdirSync(this.dir) // only when empty: a refused run leaves no folder behind
		} catch {}
	}
}

function validSecrets(values, where, next) {
	const { API_TOKEN: api, AGENT_TOKEN: agent } = values
	if (!api || !agent || api.length < 32 || agent.length < 32 || api === agent) throw stop(`${where} does not hold two different secrets of 32 characters or more.`, { args: [...next.args.filter((arg) => arg !== '--rotate'), '--rotate'], terminal: next.terminal, first: `move ${where} away` })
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
		step: () => {},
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
		const next = error.next ?? { args: argv.filter((arg) => arg !== '--yes'), terminal: true }
		say(`Next: ${next.first ? `${next.first}, then run` : 'run'} pnpm run setup${next.args.length > 0 ? ` ${next.args.join(' ')}` : ''}${next.terminal ? ' in your own terminal, without --yes' : ''}`)
		return 1
	}
}

function readArgs(argv) {
	try {
		return parseArgs({ args: argv, options: { name: { type: 'string' }, mode: { type: 'string' }, interval: { type: 'string' }, budget: { type: 'string' }, url: { type: 'string' }, update: { type: 'boolean' }, rotate: { type: 'boolean' }, adopt: { type: 'boolean' }, yes: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } }, allowPositionals: false }).values
	} catch (error) {
		throw stop(`${error.message}\n\n${HELP}`, { args: ['--help'] })
	}
}

function configDefaults(root) {
	const vars = /"vars"\s*:\s*(\{[^}]*\})/.exec(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'))?.[1]
	const parsed = vars ? JSON.parse(vars) : {}
	const defaults = Object.fromEntries(Object.values(SETTINGS).map((setting) => [setting.var, parsed[setting.var]]))
	if (Object.values(SETTINGS).some((setting) => !setting.check(defaults[setting.var] ?? ''))) throw stop('wrangler.jsonc does not hold valid defaults for SERVICE_MODE, SYNC_INTERVAL_MINUTES and ROWS_BUDGET in its top-level "vars".', { first: 'restore wrangler.jsonc with `git checkout wrangler.jsonc`', args: [] })
	return defaults
}

const configName = (root) => /"name"\s*:\s*"([^"]+)"/.exec(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'))?.[1] ?? 'wacli-claudeflare'

async function install(argv, deps, say, remember) {
	const args = readArgs(argv)
	if (args.help) {
		say(HELP)
		return 0
	}
	const retry = { args: argv }
	if (args['dry-run']) return dryRun(args, deps, say)
	if (!deps.interactive && !args.yes) throw stop('There is no terminal to confirm at (an AI agent or CI runs this). With --yes it installs on a free name or deploys to the Worker this checkout owns, and prints the account and the name before it deploys. Adopting a Worker, and rotating the secrets of an adopted one, need you to type the name in your own terminal, and are refused where an agent or CI runs.', { args: [...argv, '--yes'] })
	const home = new Home(deps.root, deps.step)
	home.inspect(retry)
	home.acquire(retry, say)
	const interrupted = (signal) => { // Ctrl-C outside a question, or a kill: the lock goes with the run
		home.release()
		process.exit(signal === 'SIGINT' ? 130 : 143)
	}
	process.once('SIGINT', interrupted)
	process.once('SIGTERM', interrupted)
	try {
		return await installLocked(argv, args, deps, home, say, remember)
	} finally {
		process.off('SIGINT', interrupted)
		process.off('SIGTERM', interrupted)
		home.release()
	}
}

function dryRun(args, deps, say) {
	const state = join(deps.root, '.install', 'install.json')
	const record = existsSync(state) ? parseRecord(readFileSync(state, 'utf8')) : null
	const name = args.name ?? record?.name ?? configName(deps.root)
	const vars = { ...configDefaults(deps.root), ...record?.vars }
	for (const [flag, setting] of Object.entries(SETTINGS)) if (args[flag] !== undefined) vars[setting.var] = args[flag]
	say(`\nDry run: nothing is written, and nothing reaches Cloudflare. Worker "${name}", settings ${shownVars(vars)}.`)
	say(`  ownership: ${record?.name === name ? `.install/install.json owns "${name}"${record.holdsKeys ? '' : ' (adopted: its secrets are not held here)'}` : `this checkout owns no Worker named "${name}"`}`)
	say('  wrangler whoami --json')
	say(`  wrangler deployments list --name ${name} --json   (a Worker that exists and is not owned is refused; ${args.adopt ? '--adopt records it and deploys nothing' : 'only --adopt at a terminal makes it owned'})`)
	if (!args.adopt) say(`  wrangler deploy --name ${name} ${Object.entries(vars).map(([key, value]) => `--var ${key}:${value}`).join(' ')} [--secrets-file .install/secrets.env.next, only for a Worker this checkout created or a confirmed rotate] --tag setup-${record?.id ?? '<new id>'} --strict`)
	say('  then /ui, /llms.txt and /wa.mjs (this checkout\'s build) on the address the deploy printed, and only then the keys, to that address alone')
	return 0
}

/**
 * A Worker exists under the name of a record whose deploy is not known to have landed: the last one failed or was cut. It is this install's only
 * when one of its versions carries this install's tag; otherwise someone else may have made it since, so nothing is deployed to it.
 */
async function claimOrStop(run, name, record, state, say) {
	const listed = await run(['versions', 'list', '--name', name, '--json'])
	let tags = null
	try {
		tags = JSON.parse(listed.stdout).map((version) => version.annotations?.['workers/tag'])
	} catch {}
	if (listed.code === 0 && tags?.includes(tagOf(record.id))) return say(`  It carries this install's tag (${tagOf(record.id)}): the last deploy reached it.`)
	throw stop(`A Worker named "${name}" exists, and no deploy of this checkout is known to have reached it: the last one did not finish, and ${tags ? `none of its recent versions carries this install's tag (${tagOf(record.id)})` : 'its versions could not be read'}. Either that deploy landed without saying so, or someone else made a Worker of this name since. Nothing was deployed. Look at "${name}" in the Cloudflare dashboard (Workers & Pages, its Deployments): if it is not yours, move ${state} away and run with --name and another name; if it is, adopt it.`, { args: ['--adopt', '--name', name], terminal: true, first: `move ${state} away` })
}

/** What this run does, from what Cloudflare and `.install/` hold and the flags. A Worker that exists and is not owned is never deployed to. */
function decide({ name, exists, record, kept, pending, update, rotate, adopt, changed, argv }) {
	const without = (flag) => argv.filter((arg) => arg !== flag)
	if (adopt) {
		if (update || rotate) return { refuse: '--adopt runs alone: it records the Worker and deploys nothing. Adopt first, then run --update or --rotate.', next: { args: ['--adopt', '--name', name], terminal: true } }
		if (!exists) return { refuse: `There is no Worker named "${name}" on this account to adopt.`, next: { args: without('--adopt') } }
		if (record) return { refuse: `This checkout already owns "${name}".`, next: { args: without('--adopt') } }
		return { adopt: true }
	}
	if (!exists) {
		if (update && !record) return { refuse: `There is no Worker named "${name}" on this account to update.`, next: { args: without('--update') } }
		const reuse = record?.holdsKeys === true
		return { deploy: true, holdsKeys: true, setAside: !reuse && (kept || pending), secrets: reuse && pending ? 'pending' : reuse && kept && !rotate ? 'kept' : 'new' }
	}
	if (!record) return { refuse: `A Worker named "${name}" exists on this account, and this checkout does not own it, so nothing is deployed to it. Pick another name with --name. If it is yours, from another checkout or a lost .install/, adopt it.`, next: { args: ['--adopt', '--name', name], terminal: true } }
	if (!record.holdsKeys) {
		if (rotate) return { deploy: true, holdsKeys: false, person: true, secrets: pending ? 'pending' : 'new' }
		if (pending) return { refuse: `A rotate of "${name}" has not finished, and this checkout adopted it, so only a person finishes it.`, next: { args: ['--rotate'], terminal: true } }
		return { deploy: update || !record.done || changed, holdsKeys: false, secrets: null }
	}
	if (pending) return { deploy: true, holdsKeys: true, secrets: 'pending' }
	if (rotate) return { deploy: true, holdsKeys: true, secrets: 'new' }
	return { deploy: update || !record.done || changed, holdsKeys: true, secrets: !record.done && kept ? 'kept' : null }
}

async function installLocked(argv, args, deps, home, say, remember) {
	const retry = { args: argv }
	const step = (n, text) => say(`[${n}/6] ${text}`)
	let account // every call after whoami goes to the account the setup chose and printed
	const run = async (wranglerArgs) => {
		const result = await deps.run(wranglerArgs, account)
		deps.step()
		return result
	}

	// 1. Prerequisites, and what this checkout holds
	step(1, 'Checking prerequisites')
	const wanted = Number(readFileSync(join(deps.root, '.nvmrc'), 'utf8').trim().split('.')[0])
	if (Number(process.versions.node.split('.')[0]) < wanted) throw stop(`Node ${wanted} or later is needed (this is ${process.versions.node}).`, { ...retry, first: `install it from https://nodejs.org or with nvm` })
	if (!existsSync(join(deps.root, 'node_modules', 'wrangler'))) throw stop('Dependencies are not installed.', { ...retry, first: 'run `pnpm install --frozen-lockfile`' })
	const defaults = configDefaults(deps.root)
	const record = home.record(retry)
	const kept = home.read(home.secrets)
	const pending = home.read(home.pending)
	remember([kept, pending].flatMap((text) => (text === null ? [] : Object.values(parseEnvFile(text))))) // an old secret can be echoed too

	let name = args.name ?? record?.name
	if (name === undefined && deps.interactive && !args.yes) name = (await deps.ask(`Worker name [${configName(deps.root)}]: `)).trim() || undefined
	name ??= configName(deps.root)
	if (!NAME_RULE.test(name)) throw stop('The Worker name must be lowercase letters, digits and hyphens, at most 63 characters, not starting or ending with a hyphen.', { args: argv.filter((arg, i) => arg !== '--name' && argv[i - 1] !== '--name') })
	const urlArg = args.url === undefined ? null : httpsOrigin(args.url)
	if (args.url !== undefined && urlArg === null) throw stop(`--url must be an https address with a plain host name and nothing after it, such as https://${name}.YOUR-SUBDOMAIN.workers.dev with your workers.dev subdomain in place of YOUR-SUBDOMAIN`, { args: argv.filter((arg, i) => arg !== '--url' && argv[i - 1] !== '--url') })
	for (const [flag, setting] of Object.entries(SETTINGS)) if (args[flag] !== undefined && !setting.check(args[flag])) throw stop(`--${flag} must be ${setting.rule}.`, { args: argv.filter((arg, i) => arg !== `--${flag}` && argv[i - 1] !== `--${flag}`) })
	if (record && record.name !== name) throw stop(`This checkout owns "${record.name}", and one checkout holds one install. Use another clone for "${name}", or continue with "${record.name}".`, { args: argv.filter((arg, i) => arg !== '--name' && argv[i - 1] !== '--name') })

	const who = await run(['whoami', '--json'])
	let accounts
	try {
		accounts = JSON.parse(who.stdout).accounts ?? []
	} catch {
		accounts = null
	}
	if (who.code !== 0 || accounts === null) throw stop('wrangler is not signed in to Cloudflare.', { ...retry, first: 'run `pnpm exec wrangler login` (a free account is enough)' })
	if (accounts.length > 1 && !deps.env.CLOUDFLARE_ACCOUNT_ID) throw stop('This login reaches more than one Cloudflare account.', { ...retry, first: 'set CLOUDFLARE_ACCOUNT_ID to the id of the one to use (`pnpm exec wrangler whoami` lists them)' })
	account = deps.env.CLOUDFLARE_ACCOUNT_ID ?? accounts[0]?.id
	if (!account) throw stop('This login reaches no Cloudflare account.', { ...retry, first: 'check `pnpm exec wrangler whoami`' })
	const accountName = accounts.find((entry) => entry.id === account)?.name
	const where = `account ${accountName ? `"${accountName}" (${account})` : account}`
	if (record && record.account !== account) throw stop(`This checkout owns "${record.name}" on another Cloudflare account (${record.account}).`, { ...retry, first: `set CLOUDFLARE_ACCOUNT_ID=${record.account}` })
	const pinned = [...readFileSync(join(deps.root, 'wrangler.jsonc'), 'utf8').matchAll(/"account_id"\s*:\s*"([^"]*)"/g)].map((match) => match[1]).find((id) => id !== account)
	if (pinned !== undefined) throw stop(`wrangler.jsonc sets account_id ${pinned}, which wrangler takes before anything the setup passes, so it would act on that account while the setup checks ${account}.`, { ...retry, first: 'remove account_id from wrangler.jsonc' })
	say('  Node, dependencies and the Cloudflare login are fine.')

	// 2. Is the name free, and whose is it?
	step(2, `Checking whether "${name}" exists on ${where}`)
	const probe = await run(['deployments', 'list', '--name', name, '--json'])
	const exists = probe.code === 0
	if (!exists && !FREE.test(probe.stdout + probe.stderr)) throw stop(`Could not tell whether a Worker named "${name}" exists, so nothing was deployed:\n${tail(probe.stdout + probe.stderr)}`, { ...retry, first: 'check your network and that `pnpm exec wrangler whoami` works with this account' })
	if (exists && record && !record.known) await claimOrStop(run, name, record, home.state, say)
	const vars = { ...defaults, ...record?.vars }
	for (const [flag, setting] of Object.entries(SETTINGS)) if (args[flag] !== undefined) vars[setting.var] = args[flag]
	const id = record?.id ?? randomBytes(8).toString('hex')
	const save = (fields) => home.saveRecord({ name, account, vars, id, label: record?.label ?? null, url: record?.url ?? null, ...fields })
	const changed = record ? Object.keys(vars).filter((key) => record.vars[key] !== vars[key]) : []
	const plan = decide({ name, exists, record, kept: kept !== null, pending: pending !== null, update: args.update === true, rotate: args.rotate === true, adopt: args.adopt === true, changed: changed.length > 0, argv })
	if (plan.refuse) throw stop(plan.refuse, plan.next)
	say(exists ? (record ? `  It exists, and this checkout owns it${record.holdsKeys ? '' : ' (adopted: it does not hold its secrets)'}.` : '  It exists.') : '  It is free.')

	const reasons = []
	if (plan.adopt) reasons.push(`This records "${name}" on ${where} as this checkout's install. It deploys nothing and sends no secret: the Worker keeps its secrets, which this checkout will not hold. A later --update deploys this checkout's code with ${shownVars(vars)}.`)
	if (plan.person) reasons.push(`This replaces both secrets (API_TOKEN and AGENT_TOKEN) of "${name}", which this checkout adopted, and deploys this checkout's code: whoever holds the old ones is signed out of /ui and the old agent key stops working.`)
	if (exists && changed.length > 0 && plan.deploy) reasons.push(`This changes ${changed.map((key) => `${key} from ${record.vars[key]} to ${vars[key]}`).join(', ')}.`)
	const person = plan.adopt || plan.person
	const what = plan.adopt ? 'Adopting a Worker' : 'Rotating the secrets of an adopted Worker'
	if (person && (args.yes || !deps.interactive)) throw stop(`${what} needs a person to type its name at a terminal, so --yes does not do it.`, { args: argv.filter((arg) => arg !== '--yes'), terminal: true })
	const sign = person ? agentSign(deps.env) : null
	if (sign) throw stop(`${what} needs you to type its name in your own terminal, and ${sign} is set here, which shows an AI agent or CI runs this. A terminal an agent drives cannot be told from yours, so the setup does not ask here.`, { args: argv, terminal: true })
	if (reasons.length > 0) {
		for (const reason of reasons) say(`  ${reason}`)
		if ((person || !args.yes) && (await deps.ask(`  Type the Worker name (${name}) to go on: `)).trim() !== name) throw stop('Not confirmed. Nothing was changed.', { args: argv.filter((arg) => arg !== '--yes'), terminal: true })
	}
	if (plan.adopt) {
		home.setAside(say)
		save({ holdsKeys: false, done: true, known: true, label: null, url: null })
		say(`\nAdopted "${name}". Run \`pnpm run setup --update\` to deploy this checkout's code to it (its secrets are kept), or \`pnpm run setup --rotate\` at a terminal to set a pair this checkout holds.`)
		return 0
	}

	// 3. Secrets
	step(3, 'Secrets')
	if (plan.setAside) home.setAside(say)
	let file = null
	if (plan.secrets === 'new') {
		const fresh = { API_TOKEN: deps.random(), AGENT_TOKEN: deps.random() }
		validSecrets(fresh, 'the generator', retry)
		remember(Object.values(fresh))
		home.write(home.pending, SECRET_NAMES.map((key) => `${key}=${fresh[key]}\n`).join(''))
		file = home.pending
		say('  Made two new secrets, saved to .install/secrets.env.next (mode 600) until a deploy with them succeeds.')
	} else if (plan.secrets === 'pending') {
		file = home.pending
		say('  Sending again the pair an earlier run made and no deploy has taken yet (.install/secrets.env.next).')
	} else if (plan.secrets === 'kept') {
		file = home.secrets
		say('  Sending the pair in .install/secrets.env again: the last deploy did not finish.')
	} else say(plan.holdsKeys ? '  Kept: the Worker keeps its secrets.' : '  None sent: the Worker keeps its secrets, which this checkout does not hold.')
	if (file !== null) validSecrets(parseEnvFile(home.read(file)), file, plan.person ? { args: argv, terminal: true } : retry)

	// 4. Deploy
	let output = ''
	let holdsKeys = plan.holdsKeys
	if (!plan.deploy) step(4, 'Deploy (already done: skipped)')
	else {
		step(4, `Deploying "${name}" to ${where} with ${shownVars(vars)}`)
		save({ holdsKeys, done: false, known: exists }) // before the deploy, so a deploy Cloudflare took but wrangler reported as failed is still this checkout's; on a free name it is not known to have landed until wrangler says so or its tag is seen
		const deployWith = (strict) => run(['deploy', '--name', name, '--tag', tagOf(id), ...Object.entries(vars).flatMap(([key, value]) => ['--var', `${key}:${value}`]), ...(file ? ['--secrets-file', file] : []), ...(strict ? ['--strict'] : [])])
		let deploy = await deployWith(true)
		output = deploy.stdout + deploy.stderr
		if (deploy.code !== 0 && STRICT_STOP.test(output)) {
			const why = `wrangler stopped before uploading anything: "${name}" was changed outside this checkout since its last deploy (in the dashboard, through the API, or with a secret one of the settings would replace):\n${tail(output)}`
			if (args.yes || !deps.interactive || agentSign(deps.env)) throw stop(`${why}\nReplacing those changes with this checkout's code needs you to type the name in your own terminal.`, { args: argv.filter((arg) => arg !== '--yes'), terminal: true })
			say(why)
			if ((await deps.ask(`  Type the Worker name (${name}) to replace those changes with this checkout's code: `)).trim() !== name) throw stop('Not confirmed. Nothing was uploaded.', { args: argv.filter((arg) => arg !== '--yes'), terminal: true })
			deploy = await deployWith(false)
			output = deploy.stdout + deploy.stderr
		}
		if (deploy.code !== 0) {
			if (/workers\.dev subdomain/i.test(output)) throw stop(`wrangler deploy failed:\n${tail(output)}\nThis account has no workers.dev subdomain yet.`, { ...retry, first: 'open https://dash.cloudflare.com, choose Workers & Pages and register your subdomain' })
			if (/required secrets have not been set/i.test(output)) throw stop(`wrangler deploy failed:\n${tail(output)}\nThe Worker holds none of the required secrets.`, { args: ['--rotate'], terminal: !holdsKeys })
			throw stop(`wrangler deploy failed:\n${tail(output)}\nThe next run deploys again${file ? ' with the same secrets' : ''}, whether or not Cloudflare took this one.`, plan.person ? { args: argv, terminal: true } : retry)
		}
		if (file === home.pending) holdsKeys = true // the deploy took the pair: the Worker holds it now
		save({ holdsKeys, done: false, known: true })
		if (file === home.pending) home.promote()
		say('  Deployed.')
	}

	// 5. Verify: the public checks on the Worker's own address, and only after they pass, the keys
	const printed = plan.deploy ? printedOrigin(name, output) : null
	const keysTo = plan.deploy ? printed : record.done ? workerOrigin(name, record.url) : null
	const origin = keysTo ?? urlArg
	const withUrl = [...argv.filter((arg, i) => arg !== '--url' && argv[i - 1] !== '--url'), '--url', `https://${name}.YOUR-SUBDOMAIN.workers.dev`]
	const findSubdomain = 'find your workers.dev subdomain in the Cloudflare dashboard (Workers & Pages, "Your subdomain") and put it in place of YOUR-SUBDOMAIN'
	if (!origin) throw stop(`No address is known: ${plan.deploy ? 'wrangler\'s output named no workers.dev address' : '.install/install.json holds none'}. The keys are not sent to an address given by hand; the public checks can run there.`, { args: withUrl, first: findSubdomain })
	if (origin === urlArg && urlArg.includes('.your-subdomain.')) throw stop('--url still holds the placeholder YOUR-SUBDOMAIN.', { args: withUrl, first: findSubdomain })
	if (urlArg && keysTo && urlArg !== keysTo) say(`  --url is used only when no address is known; checking ${keysTo}.`)
	const keptNow = home.read(home.secrets)
	const pair = holdsKeys && keptNow !== null ? validSecrets(parseEnvFile(keptNow), home.secrets, retry) : null
	step(5, `Waiting for ${origin} to answer`)
	const result = await verify(deps, origin, keysTo ? pair : null, { digest: localDigest(deps.root), deployed: plan.deploy }, say)
	const otherKeys = !plan.deploy && result.keys // the Worker answers as this checkout's build, and does not take the pair this checkout holds
	if (result.problems.length > 0) throw stop(`The deployment did not pass:\n  ${result.problems.join('\n  ')}${otherKeys ? '\nThe Worker answers as this service and does not take the keys this checkout holds: someone set other secrets on it. Running the same command again changes nothing. --rotate sets a new pair: it signs everyone out of /ui, and the agent key you gave out stops working until you give the new one.' : ''}`, otherKeys ? { args: [...argv.filter((arg) => arg !== '--rotate'), '--rotate'] } : plan.person ? { args: argv, terminal: true } : retry)
	if (pair) home.write(home.agentKey, `${pair.AGENT_TOKEN}\n`) // the file `wa login --token-file` reads
	save({ holdsKeys, done: true, known: true, ...(printed ? { label: labelOf(name, printed), url: printed } : {}) })

	// 6. Done
	step(6, 'Done')
	say(`\nYour service is at ${origin}\n`)
	say(`  Pair your phone:  ${origin}/ui`)
	say('  Sign in with the page password, then on the account page change it, turn on Cloudflare sign-in, and generate the agent\'s key.')
	say(pair ? '  The page password is API_TOKEN in .install/secrets.env. Never paste it into a chat.' : `  This checkout does not hold the page password: it is the API_TOKEN the Worker had before. Run \`pnpm run setup --rotate\`${holdsKeys ? '' : ' in your own terminal'} to set a pair this checkout holds.`)
	say(`  Give an agent:    ${origin}/llms.txt`)
	if (pair) say('  Its key is the one line of .install/agent-token: give the agent that file, or its content through the agent\'s secret setting. Never paste it into a chat.')
	if (pair && keysTo && result.otherBuild) say('  The keys were not checked: the Worker serves another build of wa.mjs than this checkout holds (normal after a git pull, before an update). `pnpm run setup --update` deploys this checkout\'s code and checks them.')
	if (pair && !keysTo) say(`  The keys were not checked: no deploy of this checkout printed this address, and a key goes only to such an address. Check them with the CLI: \`node wa.mjs login --url ${origin} --token-file .install/agent-token\`, then \`node wa.mjs account status\`.`)
	if (!pair) say('  The keys were not checked: this checkout does not hold them. Only /ui, /llms.txt and /wa.mjs were checked.')
	say(vars.SERVICE_MODE === 'read-send'
		? '  Sending is allowed (SERVICE_MODE read-send): a command that sends may run, though none exists yet and no key can call one.'
		: '  Sending is off: the service only reads (SERVICE_MODE read-only).')
	return 0
}

/** The digest of the wa.mjs this checkout last built (wrangler.jsonc's build.command writes it on every deploy), or null. */
const localDigest = (root) => /export const CLI_SHA256 = "([0-9a-f]{64})"/.exec(existsSync(join(root, 'src', 'gen', 'cli-bundle.ts')) ? readFileSync(join(root, 'src', 'gen', 'cli-bundle.ts'), 'utf8') : '')?.[1] ?? null

/** Polls until every check passes or the time is up. A deploy is answered by the old and the new version side by side for about a minute (AGENTS.md), so a failing check is retried. */
async function verify(deps, origin, secrets, build, say) {
	const until = deps.now() + VERIFY_MS
	let result
	for (;;) {
		result = await checks(deps, origin, secrets, build)
		if (result.problems.length === 0) break
		if (deps.now() + VERIFY_EVERY_MS > until) break
		await deps.sleep(VERIFY_EVERY_MS)
	}
	say(result.problems.length > 0 ? '  Not yet.' : result.keys ? '  /ui, /llms.txt, /wa.mjs (this checkout\'s build), /v1/version with each key and /status with the agent key all answer as they should.' : '  /ui, /llms.txt and /wa.mjs answer as they should.')
	return result
}

/** `{ problems, keys, otherBuild }`: `keys` when the keys were sent (and `problems` then are theirs), `otherBuild` when the Worker serves a wa.mjs this checkout did not build, so no key was sent. */
async function checks(deps, origin, secrets, build) {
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
	const served = createHash('sha256').update(cli.text).digest('hex')
	if (llms.status === 200 && cli.status === 200 && /([0-9a-f]{64})  wa\.mjs/.exec(llms.text)?.[1] !== served) problems.push('/wa.mjs does not match the sha256 that /llms.txt names')
	if (problems.length > 0) return { problems, keys: false, otherBuild: false }
	if (served !== build.digest) { // the same host's own digest proves nothing; this checkout's build does
		if (build.deployed) return { problems: ['/wa.mjs is not the build this run deployed (its sha256 differs from src/gen/cli-bundle.ts)'], keys: false, otherBuild: false }
		return { problems: [], keys: false, otherBuild: true }
	}
	if (!secrets) return { problems, keys: false, otherBuild: false } // no key leaves before the address answers as this checkout's build
	for (const [label, token] of [['the page password', secrets.API_TOKEN], ['the agent key', secrets.AGENT_TOKEN]]) {
		const res = await get('/v1/version', token)
		let mode
		try {
			mode = JSON.parse(res.text).auth?.mode
		} catch {}
		if (res.status !== 200 || mode !== 'split') problems.push(`/v1/version with ${label} answered ${res.status}, auth mode ${mode ?? 'unreadable'} (want 200, split)`)
	}
	const status = await get('/v1/accounts/default/status', secrets.AGENT_TOKEN)
	if (status.status !== 200) problems.push(`/status with the agent key answered ${status.status} (want 200)`)
	const asApi = await get('/v1/accounts/default/status', secrets.API_TOKEN)
	if (asApi.status !== 401) problems.push(`/status with the page password answered ${asApi.status} (want 401: it must not be an API key)`)
	return { problems, keys: true, otherBuild: false }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2), { ask: terminalAsk(process.stdin, process.stdout) })
