import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import * as v from 'valibot'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/gateway'
import { describeSetting, holdsASecret, MIN_AGENT_TOKEN_LENGTH, readAuth } from '../src/auth'
import { ROUTES } from '../src/api/routes'
import { CommandError, defineCommand, SCOPE_OF_EFFECT } from '../src/commands/define'
import type { CommandContext, CommandEffect } from '../src/commands/define'
import { commandNamed } from '../src/commands/registry'
import type { CommandName } from '../src/commands/registry'
import { AGENT_SCOPES, ALL_SCOPES, PAGES_CALLER, SCOPES, SEND_KEY_SCOPES } from '../src/scopes'
import type { Scope } from '../src/scopes'
import { AGENT_CALLER, AGENT_TEST_TOKEN, API, api, asAgent, scopesOf, asPages, captureLogs, failure, SAME, seedPaired, SHARED, SHORT, SPLIT_ENV, TOO_SHORT, withEnv } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

describe('which scope each command needs', () => {
	// The reviewable record: a new command, or a changed effect, has to be written here. No bearer carries `admin`.
	const NEEDS: Record<CommandName, Scope> = {
		'auth.start': 'admin',
		'auth.status': 'admin', // the pages' view, with the pairing QR or code; an agent reads account.status
		'account.status': 'read',
		'auth.cancel': 'admin',
		'auth.logout': 'admin',
		'key.create': 'admin',
		'key.rotate': 'admin',
		'key.revoke': 'admin',
		'key.send': 'admin',
		'key.chat.add': 'admin',
		'key.chat.remove': 'admin',
		'pages.password': 'admin',
		'mode.set': 'admin',
		'sync.interval': 'admin',
		'sync.quiet': 'admin',
		'pages.access.enable': 'admin',
		'pages.access.disable': 'admin',
		'chats.list': 'read',
		'chats.get': 'read',
		'chats.lookup': 'read',
		'chats.find': 'read',
		'messages.list': 'read',
		'messages.search': 'read',
		'messages.since': 'read',
		'messages.get': 'read',
		'media.get': 'sync', // asks WhatsApp's CDN for a file; the stored messages are readable without it
		'messages.send': 'send',
		'contacts.list': 'read',
		sync: 'sync',
	}

	it.each(Object.entries(NEEDS))('%s needs %s', (name, scope) => {
		expect(commandNamed(name as CommandName).scope).toBe(scope)
	})

	it('gives every effect a scope, and no command a scope other than its effect\'s', () => {
		expect(SCOPE_OF_EFFECT).toEqual({ read: 'read', fetch: 'sync', outbound: 'send', session: 'admin', local: 'admin' } satisfies Record<CommandEffect, Scope>)
		const lowered = (Object.keys(NEEDS) as CommandName[]).filter((name) => commandNamed(name).scope !== SCOPE_OF_EFFECT[commandNamed(name).effect])
		expect(lowered).toEqual([])
	})

	it('puts no route in the table that a bearer token cannot reach: pairing, cancelling and logging out are the pages\' alone', () => {
		for (const { method, path, command } of ROUTES) expect(SEND_KEY_SCOPES, `${method} ${path}`).toContain(commandNamed(command).scope) // a key the owner made able to send is the only bearer that reaches the one send route
		expect(ROUTES.filter(({ command }) => ['auth.start', 'auth.cancel', 'auth.logout', 'key.create', 'key.rotate', 'key.revoke', 'key.send', 'key.chat.add', 'key.chat.remove', 'pages.password', 'pages.access.enable', 'pages.access.disable', 'mode.set', 'sync.interval', 'sync.quiet'].includes(command))).toEqual([])
	})

	it('has scopes for the agent that leave out send and admin', () => {
		expect(SCOPES).toEqual(['read', 'sync', 'send', 'admin'])
		expect(AGENT_SCOPES).toEqual(['read', 'sync'])
		expect(ALL_SCOPES).toEqual(SCOPES)
	})
})

describe('the check inside execute', () => {
	const noSession = undefined as unknown as CommandContext['session']
	const withScopes = (scopes: readonly Scope[] | undefined, mode: CommandContext['modes']['mode'] = 'read-send') =>
		({ session: noSession, modes: { mode }, sync: undefined, sql: undefined, ...(scopes ? { scopes: new Set(scopes) } : {}) }) as unknown as CommandContext
	const ran = vi.fn(async () => ({ done: true }))
	beforeEach(() => ran.mockClear())
	const command = (effect: CommandEffect, scope?: Scope) => defineCommand({ effect, ...(scope ? { scope } : {}), params: v.object({ text: v.string('text must be a string') }), run: ran })

	it.each([
		['read', 'this token cannot read'],
		['sync', 'this token cannot sync'],
		['send', 'this token cannot send'],
		['admin', 'this token cannot pair or unlink the account; use the pages'],
	] as const)('refuses a caller without %s in the service\'s own words, before parsing the parameters and before the mode', async (scope, message) => {
		const needing = command('read', scope)
		for (const mode of ['read-only', 'read-send'] as const) {
			await expect(needing.execute(withScopes(SCOPES.filter((each) => each !== scope), mode), { text: 7 })).rejects.toEqual(expect.objectContaining({ constructor: CommandError, code: 'forbidden', message }))
		}
		expect(ran).not.toHaveBeenCalled()
		expect(await needing.execute(withScopes([scope]), { text: 'hi' })).toEqual({ done: true })
	})

	it('takes the scope from the effect, and an own scope over it', async () => {
		expect(command('outbound').scope).toBe('send')
		expect(command('session').scope).toBe('admin')
		expect(command('session', 'read').scope).toBe('read')
		await expect(command('outbound').execute(withScopes(AGENT_SCOPES), { text: 'hi' })).rejects.toThrow('this token cannot send')
	})

	it('fails closed: a context with no scopes does nothing', async () => {
		await expect(command('read').execute(withScopes(undefined), { text: 'hi' })).rejects.toThrow('this token cannot read')
	})
})

describe('Account.execute with the scopes of the caller', () => {
	const run = (account: string, name: CommandName, params: unknown, caller: unknown) =>
		runInDurableObject(env.ACCOUNT.getByName(account), (instance: Account) => instance.execute(name, params, caller as never))

	it.each(Object.entries({ 'auth.start': {}, 'auth.cancel': {}, 'auth.logout': {} } as Record<string, unknown>))('refuses %s to the scopes a bearer carries, and says use the pages', async (name, params) => {
		const refused = await run('scope-admin', name as CommandName, params, AGENT_CALLER)
		expect(refused).toEqual({ ok: false, code: 'forbidden', error: 'this token cannot pair or unlink the account; use the pages' })
	})

	it('lets every other registered command past the scope check for the scopes a bearer carries', async () => {
		const names = ['account.status', 'chats.list', 'chats.get', 'chats.lookup', 'chats.find', 'messages.list', 'messages.search', 'messages.since', 'messages.get', 'contacts.list', 'sync'] as const
		for (const name of names) expect(await run('scope-agent', name, {}, AGENT_CALLER), name).not.toMatchObject({ code: 'forbidden' })
	})

	it('does not unlink a paired account for a bearer, and does for the pages', async () => {
		await seedPaired('scope-logout')
		expect(await run('scope-logout', 'auth.logout', { force: true }, AGENT_CALLER)).toMatchObject({ ok: false, code: 'forbidden' })
		expect(await run('scope-logout', 'account.status', {}, AGENT_CALLER)).toMatchObject({ ok: true, value: { whatsapp: 'linked' } })
		expect(await run('scope-logout', 'auth.logout', { force: true }, PAGES_CALLER)).toMatchObject({ ok: true })
	})

	it('refuses the pages\' status, with its pairing QR or code and its connection check, to the scopes a bearer carries', async () => {
		expect(await run('scope-connect', 'auth.status', {}, AGENT_CALLER)).toEqual({ ok: false, code: 'forbidden', error: 'this token cannot pair or unlink the account; use the pages' })
		expect(await run('scope-connect', 'auth.status', {}, PAGES_CALLER)).toMatchObject({ ok: true, value: { state: { kind: 'unpaired' } } })
	})

	it('refuses a caller whose scopes are not a list, since RPC checks no type', async () => {
		for (const scopes of [undefined, null, 'admin', { has: () => true }, 7]) expect(await run('scope-garbage', 'chats.list', {}, scopes)).toMatchObject({ ok: false, code: 'forbidden' })
	})

	it('quotes nothing the caller sent in the refusal, and logs it as a warning with no token in it', async () => {
		const lines = captureLogs()
		const res = await run('scope-log', 'auth.start', { method: 'code', phone: '15550001111' }, AGENT_CALLER)
		expect(JSON.stringify(res)).not.toContain('1555')
		expect(lines).toEqual([expect.objectContaining({ kind: 'command', name: 'auth.start', outcome: 'error', error: { code: 'forbidden', message: 'this token cannot pair or unlink the account; use the pages' } })])
		expect(lines.methods).toEqual(['warn'])
	})
})

describe('readAuth', () => {
	const a = 'a'.repeat(MIN_AGENT_TOKEN_LENGTH)

	it.each([
		['unset', undefined, { mode: 'shared' }],
		['empty', '', { mode: 'shared' }],
		['not text', 7, { mode: 'shared' }],
		['the same as API_TOKEN', API, { mode: 'misconfigured', problem: 'same-as-api-token' }],
		['one character short', a.slice(1), { mode: 'misconfigured', problem: 'too-short' }],
		['the shortest accepted', a, { mode: 'split' }],
		['long', `${a}${a}`, { mode: 'split' }],
		['only whitespace', ' \n\t', { mode: 'shared' }],
		['with a leading space and a trailing newline', ` ${a}\n`, { mode: 'split' }],
		['one character short once trimmed', ` ${a.slice(1)} `, { mode: 'misconfigured', problem: 'too-short' }],
		['the API token with a trailing newline', `${API}\n`, { mode: 'misconfigured', problem: 'same-as-api-token' }],
	])('reads AGENT_TOKEN %s', (_what, raw, setting) => {
		expect(readAuth(withEnv({ AGENT_TOKEN: raw }))).toEqual(setting)
	})

	it('catches an AGENT_TOKEN equal to a long API_TOKEN, which the length rule cannot', () => {
		expect(readAuth(withEnv({ API_TOKEN: AGENT_TEST_TOKEN, AGENT_TOKEN: AGENT_TEST_TOKEN }))).toEqual({ mode: 'misconfigured', problem: 'same-as-api-token' })
	})

	it('compares the two secrets trimmed, so a space on the API token hides nothing', () => {
		expect(readAuth(withEnv({ API_TOKEN: ` ${AGENT_TEST_TOKEN}`, AGENT_TOKEN: `${AGENT_TEST_TOKEN}\r\n` }))).toEqual({ mode: 'misconfigured', problem: 'same-as-api-token' })
	})

	it('says the same-value problem before the length one, since it gives the agent the pages', () => {
		expect(readAuth(withEnv({ API_TOKEN: 'short', AGENT_TOKEN: 'short' }))).toEqual({ mode: 'misconfigured', problem: 'same-as-api-token' })
	})

	it('describes each setting without a token', () => {
		expect(describeSetting({ mode: 'shared' })).toEqual({ mode: 'shared' })
		expect(describeSetting({ mode: 'split' })).toEqual({ mode: 'split' })
		expect(describeSetting({ mode: 'misconfigured', problem: 'too-short' })).toEqual({ mode: 'misconfigured', problem: 'too-short' })
	})
})

describe('the scopes a bearer carries', () => {
	// (deploy, bearer) -> scopes: the whole migration rule. Titled by kind, so no test token reaches a report.
	it.each([
		['shared', 'the API token', SHARED, API, AGENT_SCOPES],
		['shared', 'the agent token', SHARED, AGENT_TEST_TOKEN, []],
		['shared', 'no token', SHARED, '', []],
		['shared', 'a wrong token', SHARED, 'nope', []],
		['split', 'the agent token', SPLIT_ENV, AGENT_TEST_TOKEN, AGENT_SCOPES],
		['split', 'the API token', SPLIT_ENV, API, []],
		['split', 'no token', SPLIT_ENV, '', []],
		['split', 'a wrong token', SPLIT_ENV, 'nope', []],
		['misconfigured (same)', 'the API token', SAME, API, []],
		['misconfigured (short)', 'the API token', TOO_SHORT, API, []],
		['misconfigured (short)', 'the short agent token', TOO_SHORT, SHORT, []],
	] as const)('in a %s deploy, %s carries the expected scopes', async (_mode, _bearer, deploy, bearer, scopes) => {
		expect(await scopesOf(deploy, bearer)).toEqual(scopes)
	})

	it('never grants admin or send to any bearer', async () => {
		for (const deploy of [SHARED, SPLIT_ENV, SAME, TOO_SHORT]) for (const bearer of [API, AGENT_TEST_TOKEN, SHORT]) expect(await scopesOf(deploy, bearer)).not.toEqual(expect.arrayContaining(['admin']))
		expect(AGENT_SCOPES).not.toContain('send')
	})

	it.each([
		[SHARED, API, true],
		[SHARED, AGENT_TEST_TOKEN, false],
		[SPLIT_ENV, API, true],
		[SPLIT_ENV, AGENT_TEST_TOKEN, true],
		[SPLIT_ENV, 'nope', false],
		[TOO_SHORT, SHORT, true],
		[TOO_SHORT, '', false],
		[SHARED, '', false],
	] as const)('knows either configured secret for the version route, case %#', async (deploy, bearer, known) => {
		expect(await holdsASecret(deploy, bearer)).toBe(known)
	})
})

const concrete = (path: string) => path.replace(':chat', 'chat_1').replace(':message', 'msg_a')
const call = (route: (typeof ROUTES)[number], init: { token: string | null; env?: Env }) =>
	api(`/v1/accounts/auth-matrix${concrete(route.path)}`, { method: route.method, body: Object.values(route.params).includes('body') ? '{}' : undefined, ...init })

describe('every route, with each kind of bearer', () => {
	const reached = (status: number) => ![401, 403, 500].includes(status) // the command ran, or refused its parameters or the account's state
	/** Whether the call got as far as the command. Only a generated key that sends reaches the send route: neither secret does, and the account says so (403). */
	const reachesTheCommand = async (route: (typeof ROUTES)[number], init: { token: string | null; env?: Env }): Promise<boolean> => {
		const res = await call(route, init)
		if (route.command !== 'messages.send') return reached(res.status)
		return res.status === 403 && JSON.stringify(await res.json()) === JSON.stringify(failure('forbidden', 'this token cannot send'))
	}

	it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))('%s: the API token in a shared deploy', async (_name, route) => {
		expect(await reachesTheCommand(route, { token: API })).toBe(true)
		expect((await call(route, { token: AGENT_TEST_TOKEN })).status).toBe(401)
		expect((await call(route, { token: null })).status).toBe(401)
	})

	it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))('%s: the agent token in a split deploy, and the API token refused', async (_name, route) => {
		expect(await reachesTheCommand(route, { token: AGENT_TEST_TOKEN, env: SPLIT_ENV })).toBe(true)
		for (const token of [API, 'nope', null]) {
			const res = await call(route, { token, env: SPLIT_ENV })
			expect(res.status).toBe(401)
			expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: 'a valid bearer token is required' } })
		}
	})

	it.each([
		['the same as the API token', SAME, [API]],
		['too short', TOO_SHORT, [API, SHORT]],
	] as const)('refuses every bearer on every route when the agent token is %s, and tells only a holder of a secret why', async (_what, deploy, holders) => {
		for (const route of ROUTES) {
			for (const token of holders) {
				const res = await call(route, { token, env: deploy })
				expect(res.status).toBe(500)
				expect(await res.json()).toEqual({ error: { code: 'internal', message: 'server misconfigured: the agent token is not usable, so no bearer token is accepted; GET /v1/version says why' } })
			}
			for (const token of ['nope', null, ...(deploy === SAME ? [AGENT_TEST_TOKEN, SHORT] : [AGENT_TEST_TOKEN])]) {
				const res = await call(route, { token, env: deploy })
				expect(res.status, `${route.method} ${route.path}`).toBe(401)
				expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: 'a valid bearer token is required' } }) // the answer of every deploy: nothing about this one
			}
		}
	})

	it('accepts a bearer whose secret was set with surrounding whitespace, since the header loses it', async () => {
		const spaced = withEnv({ API_TOKEN: `${API}\n`, AGENT_TOKEN: ` ${AGENT_TEST_TOKEN}\n` })
		const res = await api('/v1/accounts/auth-spaced/chats', { token: AGENT_TEST_TOKEN, env: spaced })
		expect(res.status).toBe(200)
		expect((await api('/v1/version', { token: API, env: spaced })).status).toBe(200)
		expect((await api('/v1/accounts/auth-spaced/chats', { token: API, env: withEnv({ API_TOKEN: ` ${API} ` }) })).status).toBe(200)
	})

	it('answers 401 for an unknown path before it says whether one exists, in a split deploy too', async () => {
		for (const path of ['/v1/accounts/acct/nope', '/v1/accounts/acct/pairing', '/v1/accounts/acct/session', '/nope']) expect((await api(path, { token: API, env: SPLIT_ENV })).status, path).toBe(401)
	})

	it.each([
		['POST', '/pairing', '{"method":"qr"}'],
		['DELETE', '/pairing', undefined],
		['DELETE', '/session', undefined],
	])('has no %s %s: not even the agent token reaches pairing, cancelling or logging out', async (method, path, body) => {
		for (const [token, deploy] of [[AGENT_TEST_TOKEN, SPLIT_ENV], [API, undefined]] as const) {
			const res = await api(`/v1/accounts/auth-gone${path}`, { method, body, token, env: deploy })
			expect(res.status).toBe(404)
			expect(await res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } })
		}
	})

	it('serves the agent helper the same as a raw call', async () => {
		expect((await asAgent('/v1/accounts/auth-matrix/status')).status).toBe(200)
	})
})

describe('the scopes the gateway hands the account', () => {
	// The MCP endpoint makes the same call and has the same test (test/mcp/scopes.test.ts): no REST route reaches a command that needs more than an agent holds,
	// so a gateway that granted every scope to every bearer passed every other test.
	const recording = (deploy: Env) => {
		const handed: unknown[] = []
		const execute = async (_name: string, _params: unknown, caller: { scopes: unknown }) => {
			handed.push(caller.scopes)
			return { ok: true, value: {} }
		}
		return { handed, deploy: { ...deploy, ACCOUNT: { getByName: () => ({ execute }) } as unknown as Env['ACCOUNT'] } }
	}

	it.each([
		['shared', SHARED, 'the API token', API],
		['split', SPLIT_ENV, 'the agent token', AGENT_TEST_TOKEN],
	] as const)('is exactly read and sync on every route, in a %s deploy, %#', async (_mode, base, _bearer, token) => {
		const { handed, deploy } = recording(base)
		for (const route of ROUTES) await call(route, { token, env: deploy })
		expect(handed).toHaveLength(ROUTES.length)
		for (const scopes of handed) expect(scopes).toEqual(['read', 'sync']) // literal, so widening AGENT_SCOPES fails here too
	})
})

describe('the options a command takes, and the scope each needs', () => {
	// An option that does more than its command's scope allows must be checked inside `run`. A new option is written here first.
	const OPTIONS: Record<CommandName, Record<string, Scope>> = {
		'auth.start': { method: 'admin', phone: 'admin' },
		'auth.status': { connect: 'admin', drawQr: 'admin' },
		'account.status': {},
		'auth.cancel': {},
		'auth.logout': { force: 'admin' },
		'key.create': { name: 'admin', send: 'admin' },
		'key.rotate': { id: 'admin' },
		'key.revoke': { id: 'admin' },
		'key.send': { id: 'admin', send: 'admin' },
		'mode.set': { mode: 'admin' },
		'sync.interval': { minutes: 'admin' },
		'sync.quiet': { sleep: 'admin', wake: 'admin', zone: 'admin' },
		'key.chat.add': { id: 'admin', chat: 'admin', jid: 'admin' },
		'key.chat.remove': { id: 'admin', row: 'admin' },
		'messages.send': { chat: 'send', jid: 'send', text: 'send' },
		'pages.password': { current: 'admin', next: 'admin' },
		'pages.access.enable': { team: 'admin', audience: 'admin', emails: 'admin' },
		'pages.access.disable': {},
		'chats.list': { kind: 'read', unread: 'read', cursor: 'read', limit: 'read' },
		'chats.get': { chat: 'read', members: 'read' },
		'chats.lookup': { phone: 'read' },
		'chats.find': { name: 'read', limit: 'read' },
		'messages.list': { chat: 'read', since: 'read', cursor: 'read', limit: 'read' },
		'messages.search': { query: 'read', chat: 'read', cursor: 'read', limit: 'read' },
		'messages.since': { since: 'read', after: 'read', incoming: 'read', cursor: 'read', limit: 'read' },
		'messages.get': { message: 'read' },
		'media.get': { message: 'sync' },
		'contacts.list': { cursor: 'read', limit: 'read' },
		sync: {},
	}
	type Schema = { entries?: Record<string, unknown>; options?: Schema[] }
	const keysOf = (schema: Schema): string[] => [...new Set([...Object.keys(schema.entries ?? {}), ...(schema.options ?? []).flatMap(keysOf)])].sort()

	it.each(Object.keys(OPTIONS) as CommandName[])('%s: every option is in the table', (name) => {
		expect(keysOf(commandNamed(name).params as Schema)).toEqual(Object.keys(OPTIONS[name]).sort())
	})

	it('has no option that needs more than its command', () => {
		const above = Object.entries(OPTIONS).flatMap(([name, options]) => Object.entries(options).filter(([, scope]) => scope !== commandNamed(name as CommandName).scope).map(([option]) => `${name} ${option}`))
		expect(above).toEqual([])
	})
})

describe('who reads the secrets', () => {
	const sources = import.meta.glob<string>(['../src/**/*.ts', '!../src/gen/**'], { eager: true, query: '?raw', import: 'default' })
	const SAYS_THE_NAME = [ // user-facing text on the account page and in the public llms.txt, which read nothing
		'../src/llms.ts: - Ask the owner to open ${origin}/ui in a browser, sign in (with Cloudflare if they turned it on, else the page password, at first the secret \\`API_TOKEN\\`), and pair by QR code or pairing code.',
		'../src/llms.ts: - Ask the owner whether they installed with \\`pnpm run setup\\`. If they did, the key is already set: skip the rest of this step. The owner gives you the one file \\`.install/agent-token\\` from their checkout, which holds only the key, or its content through your host\'s secret setting (the last point of this step). Use that file\'s full path in place of \\`~/wa-agent-token\\` in the \\`login\\` line below, and never delete or move it. Read nothing else in \\`.install/\\`: \\`.install/secrets.env\\` is the owner\'s and holds \\`API_TOKEN\\`.',
		'../src/llms.ts: - Otherwise the owner makes a key. On the pages: sign in at ${origin}/ui, press "Make a key" on the default account\'s page, name it for you, and save what it shows once to a file only the owner can read (\\`~/wa-agent-token\\`). Each agent should have its own key, so the owner can rotate or revoke one alone. Or with the Worker secret \\`AGENT_TOKEN\\` (32 characters or more, not \\`API_TOKEN\\`), as below.',
		'../src/llms.ts: - Until then the secret \\`API_TOKEN\\` also works as a bearer: do not use it, it is the owner\'s secret, not an agent\'s key. Ask for a key. A generated key does not end that; setting \\`AGENT_TOKEN\\` does, and \\`API_TOKEN\\` no longer works as an API key, so any client that uses it (a script, another agent, an MCP connector) must switch to the new key.',
		'../src/llms.ts: pnpm exec wrangler secret put AGENT_TOKEN < ~/wa-agent-token',
		'../src/ui/views.ts: ? html`<p class="muted">AGENT_TOKEN is not set, so the API token is also accepted as an agent\'s key. Set AGENT_TOKEN to give an agent a key that cannot pair or unlink.</p>`',
		'../src/ui/views.ts: : html`<p class="muted">An agent\'s key (AGENT_TOKEN) can read and sync. Pairing, cancelling and logging out are done on these pages only.</p>`',
	]
	const naming = (files: Record<string, string>) =>
		Object.entries(files).flatMap(([path, text]) => (path === '../src/auth.ts' ? [] : text.split('\n').filter((line) => /API_TOKEN|AGENT_TOKEN/.test(line)).map((line) => `${path}: ${line.trim()}`)))

	it('is src/auth.ts alone, so every reader gets them trimmed: any other line that names one is user-facing text', () => {
		expect(naming(sources)).toEqual(SAYS_THE_NAME)
	})

	it.each([
		['an indexed read', "const t = env['API_TOKEN']"],
		['a template-literal key', 'const t = env[`AGENT_TOKEN`]'],
		['destructuring', 'const { AGENT_TOKEN: t } = env'],
		['Reflect.get', "const t = Reflect.get(env, 'AGENT_TOKEN')"],
	])('catches %s', (_how, line) => {
		expect(naming({ '../src/gateway.ts': `import x\n${line}\n` })).toEqual([`../src/gateway.ts: ${line}`])
	})
})

describe('GET /v1/version', () => {
	const version = (token: string | null, deploy?: Env) => api('/v1/version', { token, env: deploy })

	it.each([
		['shared', undefined, API, { mode: 'shared' }],
		['split, with the API token', SPLIT_ENV, API, { mode: 'split' }],
		['split, with the agent token', SPLIT_ENV, AGENT_TEST_TOKEN, { mode: 'split' }],
		['same, with the API token, which is also the agent token', SAME, API, { mode: 'misconfigured', problem: 'same-as-api-token' }],
		['too short, with the API token', TOO_SHORT, API, { mode: 'misconfigured', problem: 'too-short' }],
		['too short, with the short token', TOO_SHORT, SHORT, { mode: 'misconfigured', problem: 'too-short' }],
	] as const)('says which mode is in force in a %s deploy', async (_what, deploy, token, auth) => {
		const res = await version(token, deploy)
		expect(res.status).toBe(200)
		const text = await res.text()
		expect(JSON.parse(text)).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', auth, pages: { mode: 'password' } })
		for (const secret of [API, AGENT_TEST_TOKEN, SHORT]) expect(text).not.toContain(secret)
	})

	it.each([
		[undefined, AGENT_TEST_TOKEN],
		[SPLIT_ENV, 'nope'],
		[SPLIT_ENV, null],
		[TOO_SHORT, 'nope'],
	])('answers 401 to a bearer that is neither secret, %#', async (deploy, token) => {
		expect((await version(token, deploy)).status).toBe(401)
	})
})

describe('GET /internal/handshake', () => {
	const stub = (deploy: Env): Env => ({ ...deploy, ACCOUNT: { getByName: () => ({ handshake: async () => ({ ok: true, pairingKey: { ok: true } }) }) } as unknown as Env['ACCOUNT'] })
	const handshake = (token: string | null, deploy: Env) => api('/internal/handshake', { token, env: stub(deploy) })

	it('is the owner\'s: the API token reaches it in every deploy', async () => {
		for (const deploy of [SHARED, SPLIT_ENV, SAME, TOO_SHORT]) expect((await handshake(API, deploy)).status).toBe(200)
	})

	it('is never open, and never the agent\'s: the agent token and no token are refused', async () => {
		for (const deploy of [SHARED, SPLIT_ENV, TOO_SHORT]) {
			expect((await handshake(AGENT_TEST_TOKEN, deploy)).status).toBe(401)
			expect((await handshake(null, deploy)).status).toBe(401)
		}
	})
})

describe('what the logs hold', () => {
	it('writes no line for a refused token, and none holds a token, across both deploys and every kind of bearer', async () => {
		const lines = captureLogs()
		for (const deploy of [SHARED, SPLIT_ENV, SAME, TOO_SHORT]) {
			for (const token of [API, AGENT_TEST_TOKEN, SHORT, 'nope', null]) {
				await api('/v1/accounts/log-walk/status', { token, env: deploy })
				await api('/v1/version', { token, env: deploy })
			}
		}
		await asAgent('/v1/accounts/log-walk/chats')
		await asPages('log-walk', 'auth.start', { method: 'sms' })
		const text = JSON.stringify(lines)
		for (const secret of [API, AGENT_TEST_TOKEN, SHORT]) expect(text).not.toContain(secret)
		expect(lines.filter(({ kind }) => kind !== 'command')).toEqual([])
	})
})
