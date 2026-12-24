import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import * as v from 'valibot'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Account } from '../src/gateway'
import { CommandError, defineCommand } from '../src/commands/define'
import type { CommandContext, CommandEffect } from '../src/commands/define'
import { commandNamed } from '../src/commands/registry'
import type { CommandName } from '../src/commands/registry'
import { ModeStore, SERVICE_MODES } from '../src/mode-store'
import type { ServiceMode } from '../src/mode-store'
import { DEFAULT_ACCOUNT } from '../src/account-name'
import { ROUTES } from '../src/api/routes'
import { toolsFor } from '../src/mcp/tools'
import type { Sql } from '../src/db/sql'
import type { Downloads } from '../src/media/downloads'
import type { Throttle } from '../src/throttle'
import type { Session } from '../src/wa/session'
import type { SyncPort } from '../src/wa/sync'
import { ALL_SCOPES, PAGES_CALLER } from '../src/scopes'
import { AGENT_CALLER, api, asPages } from './helpers'
import { readPage, signIn, ui } from './ui-helpers'

const noSession = undefined as unknown as Session // the commands these tests define never touch it
const noSync = undefined as unknown as SyncPort
const noSql = undefined as unknown as Sql
const noThrottle = undefined as unknown as Throttle
const noDownloads = undefined as unknown as Downloads

const inMode = (mode: ServiceMode): CommandContext => ({ session: noSession, sync: noSync, sql: noSql, account: 'default', downloads: noDownloads, viaMcp: false, throttle: noThrottle, apiToken: '', scopes: new Set(ALL_SCOPES), keyId: null, send: undefined as never, modes: { mode } as unknown as ModeStore }) // every scope, so these tests reach the mode check

const outbound = () => {
	const ran = vi.fn(async (_context: CommandContext, { text }: { text: string }) => ({ sent: text }))
	return { ran, command: defineCommand({ effect: 'outbound', params: v.object({ text: v.string('text must be a string') }), run: ran }) }
}

const refusal = (code: CommandError['code']) => expect.objectContaining({ constructor: CommandError, code })

describe('the check inside execute', () => {
	it('refuses an outbound command in read-only mode before parsing its parameters, and never runs it', async () => {
		const { command, ran } = outbound()
		await expect(command.execute(inMode('read-only'), { text: 7 })).rejects.toThrow(/sending is turned off.*account page/)
		await expect(command.execute(inMode('read-only'), 'not even an object')).rejects.toEqual(refusal('forbidden'))
		expect(ran).not.toHaveBeenCalled()
	})

	it('runs an outbound command in read-send mode, and still validates its parameters', async () => {
		const { command, ran } = outbound()
		expect(await command.execute(inMode('read-send'), { text: 'hi' })).toEqual({ sent: 'hi' })
		await expect(command.execute(inMode('read-send'), { text: 7 })).rejects.toEqual(refusal('params'))
		expect(ran).toHaveBeenCalledTimes(1)
	})

	it.each([[[]], [null], ['text'], [7]])('refuses %j as parameters, since an RPC caller can send what a route never would', async (params) => {
		const { command, ran } = outbound()
		await expect(command.execute(inMode('read-send'), params)).rejects.toEqual(refusal('params'))
		expect(ran).not.toHaveBeenCalled()
	})

	it.each(['session', 'fetch', 'local', 'read'] as const)('runs a %s command in both modes', async (effect) => {
		const command = defineCommand({ effect, params: v.object({}), run: async () => ({ done: true }) })
		for (const mode of SERVICE_MODES) expect(await command.execute(inMode(mode), {})).toEqual({ done: true })
	})

	it('fails closed: refuses an unknown effect, or a context without a mode, as read-only', async () => {
		// @ts-expect-error an unclassified command does not compile; the check refuses it anyway
		const unclassified = defineCommand({ params: v.object({}), run: async () => ({}) })
		await expect(unclassified.execute(inMode('read-only'), {})).rejects.toEqual(refusal('forbidden'))
		const { command } = outbound()
		await expect(command.execute({ session: noSession } as CommandContext, { text: 'hi' })).rejects.toEqual(refusal('forbidden'))
	})
})

describe('the registry', () => {
	// The reviewable record of how each command is classified: a new command, or a changed effect, has to be written here.
	const CLASSIFIED: Record<CommandName, CommandEffect> = {
		'auth.start': 'session',
		'auth.status': 'session',
		'auth.cancel': 'session',
		'auth.logout': 'session',
		'key.create': 'local',
		'key.rotate': 'local', // changes data kept in this service only
		'key.revoke': 'local',
		'key.send': 'local',
		'key.chat.add': 'local',
		'key.chat.remove': 'local',
		'messages.send': 'outbound', // another person sees it, and it cannot be taken back
		'pages.password': 'local',
		'mode.set': 'local', // the owner's switch for sending, run only by the pages; it must work while sending is off
		'sync.interval': 'local', // the owner's schedule, run only by the pages
		'sync.quiet': 'local',
		'pages.access.enable': 'local',
		'pages.access.disable': 'local',
		'account.status': 'read',
		'chats.list': 'read',
		'chats.get': 'read',
		'chats.lookup': 'read',
		'chats.find': 'read',
		'messages.list': 'read',
		'messages.search': 'read',
		'messages.since': 'read',
		'messages.get': 'read',
		'media.get': 'fetch', // asks WhatsApp's CDN for a file; no person or device sees it, and it opens no socket
		'contacts.list': 'read',
		sync: 'fetch', // every run tells WhatsApp the messages were delivered, and read-only mode still syncs: a service that never syncs has nothing to read
	}

	it.each(Object.entries(CLASSIFIED))('classifies %s as %s', (name, effect) => {
		expect(commandNamed(name as CommandName).effect).toBe(effect)
	})

	it.each(['constructor', '__proto__', 'toString', 'nope'])('refuses the name %s', (name) => {
		expect(() => commandNamed(name as CommandName)).toThrow(refusal('params'))
	})
})

describe('the session commands in read-only mode', () => {
	it('lets the status route through, and each of the pages\' commands, because they are session commands', async () => {
		expect((await api('/v1/accounts/mode-routes/status')).status).toBe(200)
		expect((await asPages('mode-routes', 'auth.cancel')).status).toBe(200)
		expect((await asPages('mode-routes', 'auth.logout')).status).toBe(200)
		expect((await asPages('mode-routes', 'auth.start', { method: 'sms' })).status).toBe(400) // the mode check comes first, so a bad method reaches the schema only if it passed
	})
})

describe('the Account object', () => {
	it('starts read-only, and still runs the session commands when sending is on, reporting the mode', async () => {
		const result = await runInDurableObject(env.ACCOUNT.getByName('mode-send'), async (account: Account) => {
			const before = account.mode
			await account.execute('mode.set', { mode: 'read-send' }, PAGES_CALLER)
			return { before, status: await account.execute('auth.status', {}, PAGES_CALLER) }
		})
		expect(result).toEqual({ before: 'read-only', status: { ok: true, value: { state: { kind: 'unpaired' }, serviceMode: 'read-send', sync: expect.any(Object), apiKeys: [], pickableChats: [], pageAuth: { password: null, access: null } } } })
	})

	it('answers a name that is not its own command as a parameter error, not an internal one', async () => {
		const result = await runInDurableObject(env.ACCOUNT.getByName('mode-names'), (instance: Account) => instance.execute('constructor' as CommandName, {}, PAGES_CALLER))
		expect(result).toEqual({ ok: false, code: 'params', error: 'there is no command named "constructor"' })
	})
})

describe('GET /v1/version', () => {
	it('reports no mode: the owner\'s switch is per account and lives on the pages', async () => {
		expect(await (await api('/v1/version')).json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', auth: { mode: 'shared' }, pages: { mode: 'password' } })
	})
})

describe('the stored mode', () => {
	const rows = (sql: Sql) => sql.all<{ mode: string; changed_at: number }>('SELECT mode, changed_at FROM service_mode')

	it('starts read-only with no row, whatever the env holds', () =>
		runInDurableObject(env.ACCOUNT.getByName('mode-start'), (instance: Account) => {
			expect(instance.mode).toBe('read-only')
			expect(rows(instance.sql)).toEqual([])
		}))

	it('is switched by `mode.set`, with one row written, and none when the mode is already in force', () =>
		runInDurableObject(env.ACCOUNT.getByName('mode-rows'), async (instance: Account) => {
			const written = () => instance.sql.counts.written
			let before = written()
			expect(await instance.execute('mode.set', { mode: 'read-only' }, PAGES_CALLER)).toEqual({ ok: true, value: { mode: 'read-only' } })
			expect(written() - before).toBe(0)
			before = written()
			expect(await instance.execute('mode.set', { mode: 'read-send' }, PAGES_CALLER)).toEqual({ ok: true, value: { mode: 'read-send' } })
			expect(written() - before).toBe(1)
			before = written()
			await instance.execute('mode.set', { mode: 'read-send' }, PAGES_CALLER)
			expect(written() - before).toBe(0)
			await instance.execute('mode.set', { mode: 'read-only' }, PAGES_CALLER)
			expect(rows(instance.sql)).toEqual([{ mode: 'read-only', changed_at: expect.any(Number) }])
			expect(instance.mode).toBe('read-only')
		}))

	it('survives a restart of the object', async () => {
		await asPages('mode-restart', 'mode.set', { mode: 'read-send' })
		await abortAllDurableObjects()
		expect(await runInDurableObject(env.ACCOUNT.getByName('mode-restart'), (instance: Account) => instance.mode)).toBe('read-send')
	})

	it('refuses an outbound command, then allows it in the same object with no restart', () =>
		runInDurableObject(env.ACCOUNT.getByName('mode-live'), async (instance: Account) => {
			const send = () => instance.execute('messages.send', {}, PAGES_CALLER)
			expect(await send()).toMatchObject({ ok: false, code: 'forbidden', error: expect.stringContaining('sending is turned off') })
			await instance.execute('mode.set', { mode: 'read-send' }, PAGES_CALLER)
			expect(await send()).toMatchObject({ ok: false, code: 'params' }) // past the mode check, into the parameters
			await instance.execute('mode.set', { mode: 'read-only' }, PAGES_CALLER)
			expect(await send()).toMatchObject({ ok: false, code: 'forbidden' })
		}))

	it('keeps the old answer when the write fails', () =>
		runInDurableObject(env.ACCOUNT.getByName('mode-fail'), (instance: Account) => {
			const store = new ModeStore(instance.sql)
			instance.sql.run('DROP TABLE service_mode')
			expect(() => store.set('read-send', 1)).toThrow(/service_mode/)
			expect(store.mode).toBe('read-only')
		}))

	it('refuses a value that is not a mode, and a caller that is not the pages', () =>
		runInDurableObject(env.ACCOUNT.getByName('mode-bad'), async (instance: Account) => {
			expect(await instance.execute('mode.set', { mode: 'send' }, PAGES_CALLER)).toEqual({ ok: false, code: 'params', error: 'mode must be one of read-only, read-send' })
			expect(await instance.execute('mode.set', { mode: 'read-send' }, AGENT_CALLER)).toMatchObject({ ok: false, code: 'forbidden' })
			expect(instance.mode).toBe('read-only')
		}))

	it('has no route and no tool, so an agent cannot reach it', () => {
		expect(ROUTES.filter(({ command }) => command === 'mode.set')).toEqual([])
		expect(toolsFor(ALL_SCOPES).map((tool) => tool.definition.name)).not.toContain('mode_set') // not even for a caller with every scope
		expect(commandNamed('mode.set').tool).toBeUndefined()
	})

	it('is told to an agent by `account.status`', async () => {
		expect(await (await api('/v1/accounts/mode-status/status')).json()).toMatchObject({ sending: 'off' })
		await asPages('mode-status', 'mode.set', { mode: 'read-send' })
		expect(await (await api('/v1/accounts/mode-status/status')).json()).toMatchObject({ sending: 'on' })
	})
})

describe('the account page', () => {
	const page = async (account = DEFAULT_ACCOUNT) => (await readPage(await ui(`/ui/accounts/${account}`, { cookie: await signIn() }))).text
	const switchTo = async (form: Record<string, string>) => ui('/ui/mode', { method: 'POST', form, cookie: await signIn() })
	beforeEach(async () => {
		await switchTo({ mode: 'read-only' })
	}) // the switch is the default account's, which every test here shares

	it('says once on the default account\'s page that sending is off and what that means, and offers the switch behind a box', async () => {
		const text = await page()
		expect(text.match(/Sending is off\./g)).toHaveLength(1)
		expect(text).toContain('<strong>Sending is off.</strong> This service sends no messages and changes nothing on WhatsApp.')
		expect(text).toContain('WhatsApp is told that incoming messages were delivered to this device')
		expect(text).toContain('name="mode" value="read-send"')
		expect(text).not.toContain('SERVICE_MODE')
	})

	it('shows no switch on another account\'s page, and points to the default account\'s', async () => {
		const text = await page('mode-other')
		expect(text).not.toContain('name="mode"')
		expect(text).not.toContain('<h2>Sending</h2>')
		expect(text).toContain('Only the default account sends, so this account never does. Turn sending on or off on <a href="/ui/accounts/default">the default account\'s page</a>.')
		expect(text).toContain('WhatsApp is told that incoming messages were delivered to this device') // every account receives
	})

	it('turns sending on only with the box ticked, then off with no box, on the default account', async () => {
		const refused = await switchTo({ mode: 'read-send' })
		expect(refused.status).toBe(400)
		expect(await readPage(refused)).toMatchObject({ error: 'Tick the box to confirm that sending is turned on.' })
		expect(await page()).toContain('<strong>Sending is off.</strong>')

		const on = await switchTo({ mode: 'read-send', confirm: 'on' })
		expect([on.status, on.headers.get('Location')]).toEqual([303, '/ui/accounts/default'])
		const onText = await page()
		expect(onText).toContain('<strong>Sending is on.</strong>')
		expect(onText).toContain('name="mode" value="read-only"')
		expect(await (await api(`/v1/accounts/${DEFAULT_ACCOUNT}/status`)).json()).toMatchObject({ sending: 'on' })

		const off = await switchTo({ mode: 'read-only' })
		expect(off.status).toBe(303)
		expect(await page()).toContain('<strong>Sending is off.</strong>')
	})

	it('refuses a mode that is not one, and shows the mode after a restart', async () => {
		expect((await switchTo({ mode: 'send', confirm: 'on' })).status).toBe(400)
		await switchTo({ mode: 'read-send', confirm: 'on' })
		await abortAllDurableObjects()
		expect(await page()).toContain('<strong>Sending is on.</strong>')
	})

	it('shows the mode again when a bad start re-renders the page', async () => {
		await switchTo({ mode: 'read-send', confirm: 'on' })
		const res = await ui(`/ui/accounts/${DEFAULT_ACCOUNT}/start`, { method: 'POST', form: { method: 'sms' }, cookie: await signIn() })
		expect(res.status).toBe(400)
		expect(await res.text()).toContain('<strong>Sending is on.</strong>')
	})

	it('has no switch under an account\'s path', async () => {
		expect((await ui('/ui/accounts/mode-other/mode', { method: 'POST', form: { mode: 'read-only' }, cookie: await signIn() })).status).toBe(404)
	})

	it('needs a signed-in session and the same origin, like every form', async () => {
		expect((await ui('/ui/mode', { method: 'POST', form: { mode: 'read-only' } })).status).toBe(401)
		expect((await ui('/ui/mode', { method: 'POST', form: { mode: 'read-only' }, cookie: await signIn(), site: 'cross-site' })).status).toBe(403)
	})

	it('explains a forbidden failure and where to turn sending on', async () => {
		const refusing = {
			...env,
			ACCOUNT: { getByName: () => ({ execute: async () => ({ ok: false, code: 'forbidden', error: 'sending is turned off' }) }) } as unknown as Env['ACCOUNT'],
		}
		const res = await ui('/ui/accounts/mode-page/logout', { method: 'POST', form: {}, cookie: await signIn() }, refusing)
		expect(res.status).toBe(403)
		const failed = await readPage(res)
		expect(failed).toMatchObject({ title: 'That did not work', error: 'sending is turned off' })
		expect(failed.text).toContain('Sending card on the default account&#39;s page')
	})
})
