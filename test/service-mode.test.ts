import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import * as v from 'valibot'
import { describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/gateway'
import gateway from '../src/gateway'
import { defineCommand, executeInMode, permitted } from '../src/commands/define'
import type { CommandContext, CommandEffect } from '../src/commands/define'
import type { commandNamed } from '../src/commands/registry'
import { parseServiceMode } from '../src/service-mode'
import type { ServiceMode } from '../src/service-mode'
import { api } from './helpers'
import { cookiePair, readPage, signIn, ui } from './ui-helpers'

const withMode = (mode: unknown): Env => ({ ...env, SERVICE_MODE: mode }) as unknown as Env

const MODES: ServiceMode[] = ['read-only', 'read-send']
const EFFECTS: CommandEffect[] = ['read', 'local', 'session', 'outbound']
const noContext = {} as CommandContext

/** A command the registry does not hold: the registry has no outbound command yet. */
const outboundCommand = () => {
	const ran = vi.fn(async (_context: CommandContext, { text }: { text: string }) => ({ sent: text }))
	return { ran, command: defineCommand({ effect: 'outbound', params: v.object({ text: v.string('text must be a string') }), run: ran }) }
}

describe('parseServiceMode', () => {
	it.each([
		['read-only', 'read-only'],
		['read-send', 'read-send'],
		[undefined, 'read-only'],
		[null, 'read-only'],
		['', 'read-only'],
		[' read-send', 'read-only'],
		['Read-Send', 'read-only'],
		['READ-SEND', 'read-only'],
		['read_send', 'read-only'],
		['send', 'read-only'],
		['true', 'read-only'],
		[1, 'read-only'],
		[{}, 'read-only'],
	])('turns %j into %s', (raw, mode) => {
		expect(parseServiceMode(raw)).toBe(mode)
	})
})

describe('permitted', () => {
	it.each(MODES.flatMap((mode) => EFFECTS.map((effect) => [mode, effect] as const)))('%s with a %s command', (mode, effect) => {
		expect(permitted(mode, effect)).toBe(mode === 'read-send' || effect !== 'outbound')
	})
})

describe('executeInMode', () => {
	it('refuses an outbound command in read-only mode before parsing its parameters, and never runs it', async () => {
		const { command, ran } = outboundCommand()
		await expect(executeInMode('read-only', command, noContext, { text: 7 })).rejects.toThrow(/read-only mode.*deploy setting/)
		await expect(executeInMode('read-only', command, noContext, 'not even an object')).rejects.toThrow(/read-only mode/)
		expect(ran).not.toHaveBeenCalled()
	})

	it('runs an outbound command in read-send mode, and still validates its parameters', async () => {
		const { command, ran } = outboundCommand()
		expect(await executeInMode('read-send', command, noContext, { text: 'hi' })).toEqual({ sent: 'hi' })
		await expect(executeInMode('read-send', command, noContext, { text: 7 })).rejects.toThrow('text must be a string')
		expect(ran).toHaveBeenCalledTimes(1)
	})

	it.each(['read', 'local', 'session'] as const)('runs a %s command in both modes', async (effect) => {
		const command = defineCommand({ effect, params: v.object({}), run: async () => ({ done: true }) })
		for (const mode of MODES) expect(await executeInMode(mode, command, noContext, {})).toEqual({ done: true })
	})

	it('needs every command to declare its effect', () => {
		expect(() =>
			// @ts-expect-error an unclassified command must not compile
			defineCommand({ params: v.object({}), run: async () => ({}) }),
		).not.toThrow()
	})
})

/** Switches one account's object to a mode and a command table, as the object would be if the deploy setting and the registry were so. */
const arrange = (account: string, mode: ServiceMode, command?: ReturnType<typeof outboundCommand>['command']) =>
	runInDurableObject(env.ACCOUNT.getByName(account), (instance: Account) => {
		instance.mode = mode
		if (command) instance.commandFor = (() => command) as unknown as typeof commandNamed
	})

const call = (account: string, body: unknown) =>
	api(`/v1/accounts/${account}/commands/auth.status`, { method: 'POST', body: JSON.stringify(body) })

describe('the service mode over HTTP', () => {
	it('starts every object in the deploy setting, which is checked in as read-only', async () => {
		const mode = await runInDurableObject(env.ACCOUNT.getByName('mode-default'), (instance: Account) => instance.mode)
		expect(mode).toBe('read-only')
	})

	it('answers 403 for an outbound command in read-only mode, and reports the code', async () => {
		const { command, ran } = outboundCommand()
		await arrange('mode-refused', 'read-only', command)
		const res = await call('mode-refused', { text: 'hi' })
		expect(res.status).toBe(403)
		expect(await res.json()).toEqual({ error: expect.stringMatching(/read-only mode.*deploy setting/) })
		const result = await runInDurableObject(env.ACCOUNT.getByName('mode-refused'), (instance: Account) => instance.execute('auth.status', { text: 'hi' }))
		expect(result).toMatchObject({ ok: false, code: 'forbidden' })
		expect(ran).not.toHaveBeenCalled()
	})

	it('reports forbidden, not a parameter error, when a refused command is sent bad parameters', async () => {
		const { command } = outboundCommand()
		await arrange('mode-refused-bad', 'read-only', command)
		for (const body of [{ text: 7 }, {}, { unknown: 1 }]) expect((await call('mode-refused-bad', body)).status, JSON.stringify(body)).toBe(403)
		const raw = await api('/v1/accounts/mode-refused-bad/commands/auth.status', { method: 'POST', body: '[]' })
		expect(raw.status).toBe(403)
	})

	it('runs the same command in read-send mode, with its parameters checked', async () => {
		const { command, ran } = outboundCommand()
		await arrange('mode-send', 'read-send', command)
		const ok = await call('mode-send', { text: 'hi' })
		expect(ok.status).toBe(200)
		expect(await ok.json()).toEqual({ sent: 'hi' })
		expect((await call('mode-send', { text: 7 })).status).toBe(400)
		expect(ran).toHaveBeenCalledTimes(1)
	})

	it.each(MODES)('lets the session commands through in %s mode', async (mode) => {
		await arrange(`mode-session-${mode}`, mode)
		const post = (name: string, body: unknown) => api(`/v1/accounts/mode-session-${mode}/commands/${name}`, { method: 'POST', body: JSON.stringify(body) })
		expect((await post('auth.status', {})).status).toBe(200)
		expect((await post('auth.logout', {})).status).toBe(200)
		expect((await post('auth.start', { method: 'sms' })).status).toBe(400) // reaches parameter parsing, so it was not refused
	})

	it('shows the mode on /v1/version in each setting', async () => {
		const get = (mode: unknown) => gateway.fetch(new Request('https://example.test/v1/version', { headers: { Authorization: 'Bearer test-token' } }), withMode(mode))
		expect(await (await api('/v1/version')).json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', mode: 'read-only' })
		expect(await (await get('read-send')).json()).toMatchObject({ mode: 'read-send' })
		for (const raw of ['read-only', '', 'garbage', undefined]) expect(await (await get(raw)).json(), String(raw)).toMatchObject({ mode: 'read-only' })
	})
})

describe('the account page', () => {
	const page = async (mode: unknown) => (await readPage(await ui('/ui/accounts/mode-page', { cookie: await signIn() }, withMode(mode)))).text

	it('says Read only, and that nothing is sent, in read-only mode', async () => {
		const text = await page('read-only')
		expect(text).toContain('<strong>Read only.</strong>')
		expect(text).toContain('It sends nothing to WhatsApp.')
		expect(text).not.toContain('Read and send')
	})

	it('says Read and send in read-send mode', async () => {
		const text = await page('read-send')
		expect(text).toContain('<strong>Read and send.</strong>')
		expect(text).toContain('may also send on WhatsApp')
		expect(text).not.toContain('Read only')
	})

	it.each(['', 'garbage', undefined])('shows Read only for the setting %j', async (raw) => {
		expect(await page(raw)).toContain('<strong>Read only.</strong>')
	})

	it('shows it on the page the default deploy serves', async () => {
		const res = await exports.default.fetch(new Request('https://example.test/ui/accounts/mode-page', { headers: { Cookie: cookiePair(await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } })) } }))
		expect(await res.text()).toContain('<strong>Read only.</strong>')
	})

	it('shows it again when a bad start re-renders the page', async () => {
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
