import { afterEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import type * as v from 'valibot'
import { Account } from '../src/account'
import { commandNamed } from '../src/commands/registry'
import type { CommandName } from '../src/commands/registry'
import { captureLogs } from './helpers'
import { PAGES_CALLER } from '../src/scopes'

// Every registered command, so a new one is walked too: the compiler refuses this record until it names it.
const EVERY: Record<CommandName, true> = {
	'auth.start': true,
	'auth.status': true,
	'auth.cancel': true,
	'auth.logout': true,
	'key.create': true,
	'key.rotate': true,
	'key.revoke': true,
	'key.send': true,
	'key.chat.add': true,
	'key.chat.remove': true,
	'messages.send': true,
	'pages.password': true,
	'pages.access.enable': true,
	'pages.access.disable': true,
	'account.status': true,
	sync: true,
	'chats.list': true,
	'chats.get': true,
	'chats.lookup': true,
	'chats.find': true,
	'messages.list': true,
	'messages.search': true,
	'messages.since': true,
	'messages.get': true,
	'contacts.list': true,
	'media.get': true,
}

/** Made-up: a 555 number and a phrase, each in a shape no parameter takes. */
const WRONG: unknown[] = [
	15550001111,
	{ note: 'meet at noon, 15550001111' },
	['15550001111', 'meet at noon'],
	'call 15550001111 to meet at the old mill at noon '.repeat(40),
]
const TRACES = /1555|meet|noon|mill|note|Invalid|undefined|<(jid|digits|secret|code)>/ // valibot's own words, and log's masks, which mark something sensitive put in a line

type ObjectSchema = v.StrictObjectSchema<v.ObjectEntries, v.ErrorMessage<v.StrictObjectIssue> | undefined>
type Schema = ObjectSchema | v.VariantSchema<string, ObjectSchema[], v.ErrorMessage<v.VariantIssue> | undefined>

/** Each object a command takes, with the discriminator of a variant already set to its option's value, and the keys left to fill. */
function shapesOf(schema: Schema): { base: Record<string, unknown>; keys: string[]; required: string[] }[] {
	const options = schema.type === 'variant' ? schema.options : [schema]
	const tag = schema.type === 'variant' ? schema.key : null
	return options.map((option) => {
		const keys = Object.keys(option.entries).filter((key) => key !== tag)
		const base = tag === null ? {} : { [tag]: (option.entries[tag] as v.LiteralSchema<string, undefined>).literal }
		return { base, keys: tag === null ? keys : [tag, ...keys], required: keys.filter((key) => !option.entries[key]?.type.startsWith('optional')) }
	})
}

type Call = [name: CommandName, what: string, params: Record<string, unknown>]

const CALLS = (Object.keys(EVERY) as CommandName[]).flatMap((name) =>
	shapesOf(commandNamed(name).params as Schema).flatMap(({ base, keys, required }) =>
		keys
			.flatMap((key) => WRONG.map((value): Call => [name, `${key} as ${Array.isArray(value) ? 'array' : typeof value}`, { ...base, [key]: value }]))
			.concat(required.map((key): Call => [name, `${key} missing`, base]))
			.concat([[name, 'a key it does not take', { ...base, 'meet at noon 15550001111': 1 }]]), // a misspelt filter must be told, not read as left out
	),
)

afterEach(() => {
	vi.restoreAllMocks()
})

describe('what a refused parameter says, for every command', () => {
	it('walks every parameter of every command, both options of a variant included', () => {
		expect(new Set(CALLS.map(([name]) => name))).toEqual(new Set(Object.keys(EVERY)))
		expect(CALLS.filter(([name]) => name === 'auth.start').map(([, what]) => what)).toEqual(expect.arrayContaining(['phone as number', 'phone missing', 'method as object']))
	})

	it('names what a command takes when it is sent a key it does not take', async () => {
		const run = (name: CommandName, params: Record<string, unknown>) =>
			runInDurableObject(env.ACCOUNT.getByName('command-params'), (instance: Account) => instance.execute(name, params, PAGES_CALLER))
		expect(await run('chats.list', { limit: 2, bogus: 1 })).toEqual({ ok: false, code: 'params', error: 'this call takes only the parameters kind, unread, cursor, limit' })
		expect(await run('messages.since', { from: '2026-12-14T09:30:00Z' })).toMatchObject({ ok: false, code: 'params', error: 'this call takes only the parameters since, after, incoming, cursor, limit' })
		expect(await run('sync', { force: true })).toEqual({ ok: false, code: 'params', error: 'this call takes no parameters' })
	})

	it.each(CALLS)('%s with %s is refused in the service\'s own words, quoting nothing sent, in the answer and the log line', (name, _what, params) =>
		runInDurableObject(env.ACCOUNT.getByName('command-params'), async (existing: Account, state) => {
			const instance = name === 'messages.send' ? new Account(state, { ...env, SERVICE_MODE: 'read-send' } as unknown as Env) : existing // an outbound command is refused before its parameters are read in read-only mode
			const lines = captureLogs()
			const result = await instance.execute(name, params, PAGES_CALLER)
			expect(result).toMatchObject({ ok: false, code: expect.stringMatching(/^(params|not_found)$/) }) // a string where an id goes is an id nothing has
			expect(JSON.stringify(result)).not.toMatch(TRACES)
			expect(lines.length).toBe(1)
			expect(JSON.stringify(lines)).not.toMatch(TRACES)
		}),
	)
})
