import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import * as v from 'valibot'
import { describe, expect, it, vi } from 'vitest'
import { Account } from '../src/gateway'
import { CommandError, defineCommand } from '../src/commands/define'
import type { CommandContext, CommandEffect } from '../src/commands/define'
import { commandNamed } from '../src/commands/registry'
import type { CommandName } from '../src/commands/registry'
import { readServiceMode, SERVICE_MODES } from '../src/service-mode'
import type { ServiceMode } from '../src/service-mode'
import type { Sql } from '../src/db/sql'
import type { Downloads } from '../src/media/downloads'
import type { Throttle } from '../src/throttle'
import type { Session } from '../src/wa/session'
import type { SyncPort } from '../src/wa/sync'
import { ALL_SCOPES, PAGES_CALLER } from '../src/scopes'
import { api, asPages } from './helpers'
import { readPage, signIn, ui } from './ui-helpers'

const withMode = (mode: unknown): Env => ({ ...env, SERVICE_MODE: mode }) as unknown as Env

const noSession = undefined as unknown as Session // the commands these tests define never touch it
const noSync = undefined as unknown as SyncPort
const noSql = undefined as unknown as Sql
const noThrottle = undefined as unknown as Throttle
const noDownloads = undefined as unknown as Downloads

const inMode = (mode: ServiceMode): CommandContext => ({ session: noSession, mode, sync: noSync, sql: noSql, account: 'default', downloads: noDownloads, viaMcp: false, throttle: noThrottle, apiToken: '', scopes: new Set(ALL_SCOPES), keyId: null, send: undefined as never }) // every scope, so these tests reach the mode check

const outbound = () => {
	const ran = vi.fn(async (_context: CommandContext, { text }: { text: string }) => ({ sent: text }))
	return { ran, command: defineCommand({ effect: 'outbound', params: v.object({ text: v.string('text must be a string') }), run: ran }) }
}

const refusal = (code: CommandError['code']) => expect.objectContaining({ constructor: CommandError, code })

describe('readServiceMode', () => {
	it.each([
		['read-send', { mode: 'read-send' }],
		['read-only', { mode: 'read-only' }],
		[undefined, { mode: 'read-only' }],
		['', { mode: 'read-only', unrecognized: '' }],
		['Read-Send', { mode: 'read-only', unrecognized: 'Read-Send' }],
		[' read-send ', { mode: 'read-only', unrecognized: ' read-send ' }],
		[1, { mode: 'read-only', unrecognized: '1' }],
	])('reads %j as %j', (raw, setting) => {
		expect(readServiceMode(withMode(raw))).toStrictEqual(setting)
	})
})

describe('the check inside execute', () => {
	it('refuses an outbound command in read-only mode before parsing its parameters, and never runs it', async () => {
		const { command, ran } = outbound()
		await expect(command.execute(inMode('read-only'), { text: 7 })).rejects.toThrow(/read-only mode.*deploy setting/)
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
	it('reads the deploy setting, which the tests pin to read-only', async () => {
		const mode = await runInDurableObject(env.ACCOUNT.getByName('mode-default'), (instance: Account) => instance.mode)
		expect(mode).toBe('read-only')
	})

	it('takes read-send from its env, and still runs the session commands', async () => {
		const result = await runInDurableObject(env.ACCOUNT.getByName('mode-send'), async (_instance, state) => {
			const account = new Account(state, withMode('read-send'))
			return { mode: account.mode, status: await account.execute('auth.status', {}, PAGES_CALLER) }
		})
		expect(result).toEqual({ mode: 'read-send', status: { ok: true, value: { state: { kind: 'unpaired' }, sync: expect.any(Object), apiKeys: [], pickableChats: [], pageAuth: { password: null, access: null } } } })
	})

	it('answers a name that is not its own command as a parameter error, not an internal one', async () => {
		const result = await runInDurableObject(env.ACCOUNT.getByName('mode-names'), (instance: Account) => instance.execute('constructor' as CommandName, {}, PAGES_CALLER))
		expect(result).toEqual({ ok: false, code: 'params', error: 'there is no command named "constructor"' })
	})
})

describe('GET /v1/version', () => {
	const version = async (raw?: unknown) => (await api('/v1/version', raw === undefined ? {} : { env: withMode(raw) })).json()

	it('shows the pinned mode', async () => {
		expect(await version()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', mode: 'read-only', auth: { mode: 'shared' }, pages: { mode: 'password' } })
	})

	it.each([
		['read-send', { mode: 'read-send' }],
		['', { mode: 'read-only', unrecognizedMode: '' }],
		['Read-Send', { mode: 'read-only', unrecognizedMode: 'Read-Send' }],
	])('shows the setting %j as %j', async (raw, shown) => {
		expect(await version(raw)).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', auth: { mode: 'shared' }, pages: { mode: 'password' }, ...shown })
	})
})

describe('the account page', () => {
	const page = async (raw: unknown) => (await readPage(await ui('/ui/accounts/mode-page', { cookie: await signIn() }, withMode(raw)))).text

	it('says what read-only does and does not do', async () => {
		const text = await page('read-only')
		expect(text).toContain('<strong>Read only.</strong>')
		expect(text).toContain('It sends no messages and changes nothing on WhatsApp.')
		expect(text).toContain('WhatsApp is told that incoming messages were delivered to this device')
		expect(text).not.toContain('not recognized')
	})

	it('says Read and send in read-send mode', async () => {
		const text = await page('read-send')
		expect(text).toContain('<strong>Read and send.</strong>')
		expect(text).not.toContain('Read only')
	})

	it('warns, escaped, when the setting is not recognized', async () => {
		const text = await page('<b>Read-Send</b>')
		expect(text).toContain('SERVICE_MODE is set to "&lt;b&gt;Read-Send&lt;/b&gt;", which is not recognized, so the service is read-only.')
		expect(text).toContain('<strong>Read only.</strong>')
	})

	it('shows the mode again when a bad start re-renders the page', async () => {
		const res = await ui('/ui/accounts/mode-page/start', { method: 'POST', form: { method: 'sms' }, cookie: await signIn() }, withMode('read-send'))
		expect(res.status).toBe(400)
		expect(await res.text()).toContain('<strong>Read and send.</strong>')
	})

	it('explains a forbidden failure and that the mode is a deploy setting', async () => {
		const refusing = {
			...env,
			ACCOUNT: { getByName: () => ({ execute: async () => ({ ok: false, code: 'forbidden', error: 'read-only mode' }) }) } as unknown as Env['ACCOUNT'],
		}
		const res = await ui('/ui/accounts/mode-page/logout', { method: 'POST', form: {}, cookie: await signIn() }, refusing)
		expect(res.status).toBe(403)
		const failed = await readPage(res)
		expect(failed).toMatchObject({ title: 'That did not work', error: 'read-only mode' })
		expect(failed.text).toContain('deploy setting')
	})
})
