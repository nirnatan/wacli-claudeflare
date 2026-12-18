import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Account } from '../../src/gateway'
import { toolsFor } from '../../src/mcp/tools'
import { AGENT_SCOPES } from '../../src/scopes'
import { SYNC_TIMING } from '../../src/wa/sync-run'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../../src/wa/sync-state'
import { message, upsert } from '../fixtures/events'
import { FakeWhatsApp } from '../fake-whatsapp'
import { captureLogs, later, seedAccount, seedPaired, useFake } from '../helpers'
import { get, post, seedReadAccount, T } from '../read/fixture'
import type { Seeded } from '../read/fixture'
import { callTool, RESULT_NAMES, send } from './helpers'

const ACCOUNT = 'mcp-calls'
let k: Seeded

beforeAll(async () => {
	await seedPaired(ACCOUNT)
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

const mcp = (name: string, args: Record<string, unknown> = {}) => callTool(name, args, { account: ACCOUNT })

/** A sync over the fake that drains one queued message, and a second call right after it, which is held. */
async function syncTwice(account: string) {
	await seedPaired(account)
	const wa = new FakeWhatsApp()
	await useFake(account, wa, (socket) =>
		later(() => {
			socket.open()
			socket.startQueue()
			socket.deliver('messages.upsert', { ...upsert(message({ id: 'MCP1', text: 'over mcp' }))['messages.upsert'], type: 'append' })
			socket.queueSent()
		}),
	)
	await runInDurableObject(env.ACCOUNT.getByName(account), (instance: Account) => {
		instance.sync.timing = { ...SYNC_TIMING, quietMs: 20, quietWithoutFlagMs: 50, deadlineMs: 5_000, pollMs: 10 }
	})
	const ran = await callTool('sync', {}, { account })
	const held = await callTool('sync', {}, { account })
	return { wa, ran, held }
}

/** Every key, and every string value, anywhere in a result. */
function namesIn(value: unknown, into = new Set<string>()): Set<string> {
	if (typeof value === 'string') into.add(value)
	else if (Array.isArray(value)) for (const item of value) namesIn(item, into)
	else if (typeof value === 'object' && value !== null)
		for (const [key, item] of Object.entries(value)) {
			into.add(key)
			namesIn(item, into)
		}
	return into
}

/** Every key that names a time, with a value that is not an ISO string or null: a number there is a time a model cannot read. `Ms` and `Seconds` keys are durations. */
function numericTimes(value: unknown, path = ''): string[] {
	if (Array.isArray(value)) return value.flatMap((item, i) => numericTimes(item, `${path}[${i}]`))
	if (typeof value !== 'object' || value === null) return []
	return Object.entries(value).flatMap(([key, item]) => (/(At|Time)$|^(time|since|until|day|date)$/.test(key) && typeof item === 'number' ? [`${path}.${key}`] : numericTimes(item, `${path}.${key}`)))
}

describe('every time a tool returns', () => {
	it('is an ISO string or null, in the results of all tools, a sync that ran and one that was held included', async () => {
		const { ran, held } = await syncTwice('mcp-times')
		expect(ran.value.newestMessageAt).toMatch(/Z$/) // the walk below would pass on a run that returned nothing
		expect(held.value.outcome).toBe('held')
		const results = [ran, held, await callTool('account_status', {}, { account: 'mcp-times-unpaired' })]
		const tools = toolsFor(AGENT_SCOPES).map(({ definition }) => definition.name).filter((name) => name !== 'sync') // the sync is `ran` and `held`
		const calls: Record<string, Record<string, unknown>> = {
			account_status: {},
			chats_list: {},
			chats_get: { chat: k.group, members: true },
			chats_find: { name: 'annie' },
			chats_lookup: { phone: '+1 555 000 1111' },
			messages_list: { chat: k.group },
			messages_search: { query: 'picnic' },
			messages_since: { since: '2025-01-01T00:00:00Z', limit: 1 },
			messages_get: { message: k.m.hello },
			contacts_list: {},
			media_get: { message: k.m.hello }, // a message with no file: the walk covers what a refusal returns
		}
		expect(Object.keys(calls).sort(), 'a tool needs a call here').toEqual(tools.sort())
		for (const tool of tools) results.push(await mcp(tool, calls[tool]))
		expect(results.flatMap(({ value }) => numericTimes(value))).toEqual([])
	})

	it('is found by the walk when a number is there', () => {
		expect(numericTimes({ a: [{ nextSyncAt: 1765584000000 }], durationMs: 5, counters: { newestMessageAt: null } })).toEqual(['.a[0].nextSyncAt'])
	})
})

describe('the result names a description may give in backticks', () => {
	it('each appear in a real result of the tools, so a renamed or removed field fails the description guard\'s list', async () => {
		const { ran, held } = await syncTwice('mcp-result-names')
		const results = [ran, held, await callTool('account_status', {}, { account: 'mcp-result-names-unpaired' })]
		for (const [tool, args] of [
			['account_status', {}],
			['chats_list', {}],
			['chats_get', { chat: k.group, members: true }],
			['chats_find', { name: 'annie' }], // a push name the owner saved over
			['messages_list', { chat: k.group }],
			['messages_get', { message: k.m.photo }], // names its `media`
			['messages_since', { since: '2025-01-01T00:00:00Z', limit: 1 }],
			['contacts_list', {}],
		] as const)
			results.push(await mcp(tool, args))
		const seen = namesIn(results.map(({ value }) => value))
		for (const name of RESULT_NAMES) expect(seen, name).toContain(name)
	})
})

describe('a tool returns what its command returns, as REST does', () => {
	const SINCE = new Date(T).toISOString()
	const same: [string, () => Promise<{ value: unknown }>, () => Promise<Response>][] = [
		['chats_list', () => mcp('chats_list', { limit: 2 }), () => get(ACCOUNT, '/chats?limit=2')],
		['chats_list (unread)', () => mcp('chats_list', { unread: true, kind: 'dm' }), () => get(ACCOUNT, '/chats?unread=true&kind=dm')],
		['chats_get', () => mcp('chats_get', { chat: k.group }), () => get(ACCOUNT, `/chats/${k.group}`)],
		['chats_get (members)', () => mcp('chats_get', { chat: k.group, members: true }), () => get(ACCOUNT, `/chats/${k.group}?members=true`)],
		['chats_lookup', () => mcp('chats_lookup', { phone: '+1 555 000 1111' }), () => post(ACCOUNT, '/chats/lookup', { phone: '+1 555 000 1111' })],
		['chats_find', () => mcp('chats_find', { name: 'ann' }), () => post(ACCOUNT, '/chats/find', { name: 'ann' })],
		['messages_list', () => mcp('messages_list', { chat: k.ann }), () => get(ACCOUNT, `/chats/${k.ann}/messages`)],
		['messages_list (since)', () => mcp('messages_list', { chat: k.ann, since: SINCE }), () => get(ACCOUNT, `/chats/${k.ann}/messages?since=${SINCE}`)],
		['messages_search', () => mcp('messages_search', { query: 'picnic' }), () => post(ACCOUNT, '/messages/search', { query: 'picnic' })],
		['messages_since', () => mcp('messages_since', { since: SINCE, incoming: true }), () => get(ACCOUNT, `/messages?since=${SINCE}&incoming=true`)],
		['messages_get', () => mcp('messages_get', { message: k.m.hello }), () => get(ACCOUNT, `/messages/${k.m.hello}`)],
		['contacts_list', () => mcp('contacts_list', {}), () => get(ACCOUNT, '/contacts')],
		['account_status', () => mcp('account_status', {}), () => get(ACCOUNT, '/status')],
	]

	it.each(same)('%s', async (_name, viaMcp, viaRest) => {
		const tool = await viaMcp()
		const rest = await viaRest()
		expect(rest.status).toBe(200)
		expect(tool.value).toEqual(await rest.json())
	})

	it('hands a page its cursor, and the next page is the next page', async () => {
		const first = await mcp('chats_list', { limit: 1 })
		const second = await mcp('chats_list', { limit: 1, cursor: first.value.nextCursor })
		expect(second.value.items[0].id).not.toBe(first.value.items[0].id)
	})

	it('holds a whole message text, as a model reads it', async () => {
		const { value } = await mcp('messages_get', { message: k.m.long })
		expect(value.item.text.length).toBeGreaterThan(2_000)
	})
})

describe('what a failure looks like to a model', () => {
	it.each([
		['an unknown chat', 'chats_get', { chat: 'chat_9999' }, 'not_found', 'there is no such chat: take the id from a chat list or a search result'],
		['a malformed message id', 'messages_get', { message: 'msg_SECRET' }, 'not_found', 'there is no such message: take the id from a message list, a search result or the inbox'],
		['a limit out of range', 'chats_list', { limit: 500 }, 'params', 'limit must be a whole number from 1 to 200'],
		['a missing parameter', 'chats_get', {}, 'params', 'chat is required'],
		['null for an optional argument', 'chats_list', { limit: null }, 'params', 'limit must be a whole number from 1 to 200'], // accepted as absent only once a real client sends it
		['a time that does not exist', 'messages_since', { since: '2026-02-30T00:00:00Z' }, 'params', 'since must be a date and a time that exist'],
		['a time that is not ISO', 'messages_since', { since: 'yesterday' }, 'params', 'since must be an ISO 8601 time in UTC ending in Z'], // one rule, not the existence check beside it
		['a foreign cursor', 'contacts_list', { cursor: 'SECRETCURSOR' }, 'not_found', 'there is no such page: take the cursor from the nextCursor of the previous page of the same list'],
	] as const)('is an error result with the service\'s code and words for %s', async (_what, tool, args, code, text) => {
		const { reply, isError, value } = await mcp(tool, args)
		expect(reply.status).toBe(200) // the call reached the tool: HTTP says nothing is wrong, and a client does not read a 4xx as a lost login
		expect(isError).toBe(true)
		expect(value).toEqual({ error: { code, message: text } })
	})

	it('names one rule for a since on messages_list that is not ISO, as over REST', async () => {
		const { isError, value } = await mcp('messages_list', { chat: k.ann, since: '2026-12-14' })
		expect(isError).toBe(true)
		expect(value).toEqual({ error: { code: 'params', message: 'since must be an ISO 8601 time in UTC ending in Z' } })
	})

	it.each([
		['a key the tool does not take', 'chats_list', { limit: 2, bogus: 1 }, 'this call takes only the parameters kind, unread, cursor, limit'],
		['a misspelt filter, which must not answer unfiltered', 'messages_since', { from: '2026-12-14T09:30:00Z' }, 'this call takes only the parameters since, after, incoming, cursor, limit'],
		['any key to a tool that takes none', 'sync', { force: true }, 'this call takes no parameters'],
	] as const)('refuses %s, naming what the tool takes and never the key', async (_what, tool, args, text) => {
		const { isError, value } = await mcp(tool, args)
		expect(isError).toBe(true)
		expect(value).toEqual({ error: { code: 'params', message: text } })
	})

	it('says there is no such tool for a name it does not list, as a protocol error, without the name', async () => {
		const { reply } = await mcp('auth_start', { method: 'qr' })
		expect(reply.json.error).toEqual({ code: -32602, message: 'there is no such tool' })
		for (const name of ['auth_cancel', 'auth_logout', 'auth_status', 'account.status', 'SECRETTOOL']) {
			const refused = await mcp(name)
			expect(refused.reply.json.error.code).toBe(-32602)
			expect(JSON.stringify(refused.reply.json)).not.toContain('SECRET')
		}
	})

	it('has arguments that are not an object refused by the protocol layer as invalid params, without quoting them', async () => {
		const { reply } = await callTool('chats_list', 'SECRET' as unknown as Record<string, unknown>, { account: ACCOUNT })
		expect(reply.json.error.code).toBe(-32602)
		expect(JSON.stringify(reply.json)).not.toContain('SECRET')
	})

	it('runs a call with no arguments key at all', async () => {
		const reply = await send('tools/call', { name: 'chats_list' }, { account: ACCOUNT })
		expect(reply.json.result.isError).toBeUndefined()
		expect(JSON.parse(reply.json.result.content[0].text)).toHaveProperty('items')
	})

	it('does not echo what a caller sent, in an error or in a log line', async () => {
		const lines = captureLogs()
		const calls: [string, Record<string, unknown>][] = [
			['chats_get', { chat: 'chat_SECRETID' }],
			['messages_get', { message: 'msg_SECRETID' }],
			['contacts_list', { cursor: 'SECRETCURSOR' }],
			['chats_lookup', { phone: 'SECRET' }],
			['chats_find', { name: { SECRET: 1 } }],
			['messages_search', { query: 'SECRETWORDS', chat: 'chat_SECRETID' }],
			['messages_since', { since: 'SECRET' }],
			['chats_list', { limit: 'SECRET' }],
			['chats_list', { 'SECRET15550001111@s.whatsapp.net': 1, unread: 'SECRET' }],
		]
		for (const [tool, args] of calls) {
			const { reply, isError } = await mcp(tool, args)
			expect(isError, tool).toBe(true)
			expect(JSON.stringify(reply.json)).not.toMatch(/SECRET/i)
		}
		expect(JSON.stringify(lines)).not.toMatch(/SECRET/i)
		expect(lines.filter((line) => line.kind === 'command')).toHaveLength(calls.length)
		expect(new Set(lines.methods)).toEqual(new Set(['warn'])) // a caller's mistake is a warning
		vi.restoreAllMocks()
	})
})

describe('the log of a call', () => {
	it('is the one command line REST writes, with no JID, no long number, no name and no message text, and no line of the protocol', async () => {
		const lines = captureLogs()
		const calls: [string, Record<string, unknown>][] = [
			['chats_list', {}],
			['chats_get', { chat: k.group }],
			['chats_lookup', { phone: '+1 555 000 1111' }],
			['chats_find', { name: 'Ann Example' }],
			['messages_list', { chat: k.ann }],
			['messages_search', { query: 'picnic needle' }],
			['messages_since', { since: new Date(T).toISOString() }],
			['messages_get', { message: k.m.hello }],
			['contacts_list', {}],
			['account_status', {}],
		]
		for (const [tool, args] of calls) expect((await mcp(tool, args)).isError, tool).toBe(false)
		await callTool('chats_list', {}, { account: ACCOUNT, era: 'legacy' })
		expect(lines).toHaveLength(calls.length + 1)
		expect(lines.map((line) => line.kind)).toEqual(Array(calls.length + 1).fill('command'))
		expect(lines.slice(0, calls.length).map((line) => line.name)).toEqual(['chats.list', 'chats.get', 'chats.lookup', 'chats.find', 'messages.list', 'messages.search', 'messages.since', 'messages.get', 'contacts.list', 'account.status'])
		const dump = JSON.stringify(lines)
		expect(dump).not.toMatch(/<(jid|digits|secret|code)>/)
		expect(dump).not.toMatch(/@(s\.whatsapp\.net|lid|g\.us)/)
		expect(dump).not.toMatch(/\d{7,}/)
		expect(dump).not.toMatch(/picnic|plates|needle|driving|Ann|Bob|Annie|Trip/)
		vi.restoreAllMocks()
	})

	it('writes the list, discovery and handshake of a client as nothing: they reach no command', async () => {
		const lines = captureLogs()
		await callTool('chats_list', {}, { account: ACCOUNT }) // warm
		lines.length = 0
		await send('tools/list', {}, { account: ACCOUNT })
		await send('server/discover', {}, { account: ACCOUNT })
		await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }, { account: ACCOUNT, era: 'legacy' })
		expect(lines).toEqual([])
		vi.restoreAllMocks()
	})
})

describe('rows a call writes', () => {
	it('is 0 for every read tool, on an account that is paired and has stored messages', async () => {
		const written = () => runInDurableObject(env.ACCOUNT.getByName(ACCOUNT), async (instance: Account) => (await instance.ready, instance.sql.counts.written))
		await mcp('chats_list') // the first command of an object may set its alarm
		const before = await written()
		for (const [tool, args] of [
			['chats_list', {}],
			['chats_get', { chat: k.group }],
			['chats_lookup', { phone: '15550001111' }],
			['chats_find', { name: 'ann' }],
			['messages_list', { chat: k.ann }],
			['messages_search', { query: 'picnic' }],
			['messages_since', { since: '2025-01-01T00:00:00Z', incoming: true }],
			['messages_get', { message: k.m.hello }],
			['contacts_list', {}],
			['account_status', {}],
		] as const) {
			expect((await mcp(tool, args)).isError, tool).toBe(false)
		}
		expect((await written()) - before).toBe(0)
	})
})

describe('the sync tool', () => {
	it('refuses an account that is not paired, as a result a model can read', async () => {
		const { isError, value } = await callTool('sync', {}, { account: 'mcp-sync-unpaired' })
		expect(isError).toBe(true)
		expect(value).toEqual({ error: { code: 'conflict', message: 'the account is not paired' } })
	})

	it('runs, and then holds a second call as a result and not an error', async () => {
		const { wa, ran, held } = await syncTwice('mcp-sync-ok')
		expect(ran.isError).toBe(false)
		expect(ran.value).toMatchObject({ outcome: 'ok', ended: 'drained', messagesStored: 1 })
		expect(held.isError).toBe(false)
		expect(held.value).toEqual({ outcome: 'held', lastRunEndedAt: expect.stringMatching(/Z$/), retryAfterMs: expect.any(Number) })
		expect(wa.sockets).toHaveLength(1)
	})

	it('says when the day\'s budget lets it run again', async () => {
		await seedPaired('mcp-sync-budget')
		await seedAccount('mcp-sync-budget', (_store, sql) => new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, budgetDay: new Date().toISOString().slice(0, 10), budgetRows: 69_999 }))
		const { isError, value } = await callTool('sync', {}, { account: 'mcp-sync-budget' })
		expect(isError).toBe(true)
		expect(value.error).toMatchObject({ code: 'budget', retryAfterSeconds: expect.any(Number) })
		expect(value.error.retryAfterSeconds).toBeGreaterThan(0)
	})
})
