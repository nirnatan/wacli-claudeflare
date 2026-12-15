import { beforeAll, describe, expect, it, vi } from 'vitest'
import { captureLogs } from '../helpers'
import { get, post, seedReadAccount, T } from './fixture'
import type { Seeded } from './fixture'

const ACCOUNT = 'read-privacy'
let k: Seeded

beforeAll(async () => {
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

/** One request for every route, and the failures each can give. */
const requests = (): [string, () => Promise<Response>][] => [
	['GET /chats', () => get(ACCOUNT, '/chats?limit=2')],
	['GET /chats/:chat (group)', () => get(ACCOUNT, `/chats/${k.group}`)],
	['GET /chats/:chat (person)', () => get(ACCOUNT, `/chats/${k.ann}`)],
	['POST /chats/lookup', () => post(ACCOUNT, '/chats/lookup', { phone: '+1 555 000 1111' })],
	['GET /chats/:chat/messages', () => get(ACCOUNT, `/chats/${k.ann}/messages`)],
	['GET /chats/:chat/messages (group)', () => get(ACCOUNT, `/chats/${k.group}/messages`)],
	['POST /messages/search', () => post(ACCOUNT, '/messages/search', { query: 'picnic' })],
	['POST /messages/search (excerpt)', () => post(ACCOUNT, '/messages/search', { query: 'needle' })],
	['GET /messages/:message', () => get(ACCOUNT, `/messages/${k.m.hello}`)],
	['GET /contacts', () => get(ACCOUNT, '/contacts')],
	['POST /chats/find', () => post(ACCOUNT, '/chats/find', { name: 'Ann Example' })],
	['GET /messages?since=', () => get(ACCOUNT, `/messages?since=${new Date(T).toISOString()}&incoming=true`)],
	['GET /chats?unread=true', () => get(ACCOUNT, '/chats?unread=true')],
]

const failures = (): [string, () => Promise<Response>][] => [
	['an unknown chat', () => get(ACCOUNT, '/chats/chat_SECRETID')],
	['a malformed message id', () => get(ACCOUNT, '/messages/msg_SECRETID')],
	['a foreign cursor', () => get(ACCOUNT, '/contacts?cursor=SECRETCURSOR')],
	['an unknown chat in a search', () => post(ACCOUNT, '/messages/search', { query: 'SECRETWORDS', chat: 'chat_SECRETID' })],
	['a bad phone', () => post(ACCOUNT, '/chats/lookup', { phone: 'SECRET' })],
	['a bad limit', () => get(ACCOUNT, '/chats?limit=SECRET')],
	['a body key that is a JID', () => post(ACCOUNT, '/chats/lookup', { phone: '15550001111', 'SECRET15550001111@s.whatsapp.net': 1 })],
	['a query name that is a phrase', () => get(ACCOUNT, '/chats?SECRET%20meet%20at%20noon=1')],
	['a name in the phone route', () => post(ACCOUNT, '/chats/lookup', { name: 'SECRET', phone: '15550001111' })],
	['a name of the wrong type', () => post(ACCOUNT, '/chats/find', { name: { SECRET: 1 } })],
	['a name in the URL', () => post(ACCOUNT, '/chats/find?name=SECRET', { name: 'SECRET' })],
	['a bad since', () => get(ACCOUNT, '/messages?since=SECRET')],
	['a malformed message id as after', () => get(ACCOUNT, '/messages?after=msg_SECRETID')],
	['a foreign cursor in the inbox', () => get(ACCOUNT, `/messages?since=${new Date(T).toISOString()}&cursor=SECRETCURSOR`)],
	['a bad unread', () => get(ACCOUNT, '/chats?unread=SECRET')],
]

const ROUTER_REFUSALS = new Set(['a bad limit', 'a body key that is a JID', 'a query name that is a phrase', 'a name in the phone route', 'a name in the URL', 'a bad since', 'a bad unread']) // refused before any command runs

const keysOf = (value: unknown): string[] =>
	typeof value !== 'object' || value === null ? [] : Object.entries(value).flatMap(([key, child]) => [key].concat(keysOf(child)))

describe('what a response carries', () => {
	it.each(requests())('has no raw payload, in any field of %s', async (_name, call) => {
		const res = await call()
		expect(res.status).toBe(200)
		const body: unknown = await res.json()
		expect(keysOf(body)).not.toContain('raw')
		expect(JSON.stringify(body)).not.toContain('"0":7') // the seeded bytes of a raw payload
	})

	it.each(failures())('does not quote the input in an error for %s', async (_name, call) => {
		const res = await call()
		expect(res.status).toBeGreaterThanOrEqual(400)
		expect(JSON.stringify(await res.json())).not.toMatch(/SECRET/i)
	})
})

describe('what the logs carry', () => {
	it('is one command line per call, with no JID, no long number, no name and no message text', async () => {
		const lines = captureLogs()
		const calls = [...requests(), ...failures()]
		for (const [, call] of calls) await call()
		const written = lines.filter((line) => line.kind === 'command')
		expect(written).toHaveLength(calls.filter(([name]) => !ROUTER_REFUSALS.has(name)).length)
		const dump = JSON.stringify(lines)
		expect(dump).not.toMatch(/<(jid|digits|secret|code)>/) // log masks these before a line is written, so a mask is the trace of something sensitive put in a line
		expect(dump).not.toMatch(/@(s\.whatsapp\.net|lid|g\.us)/)
		expect(dump).not.toMatch(/\d{7,}/)
		expect(dump).not.toMatch(/picnic|plates|needle|driving|Ann|Bob|Annie|Trip|SECRET/)
		expect(written.map((line) => line.name)).toEqual(expect.arrayContaining(['chats.list', 'chats.get', 'chats.lookup', 'chats.find', 'messages.list', 'messages.search', 'messages.get', 'messages.since', 'contacts.list']))
		vi.restoreAllMocks()
	})

	it('writes a failure to find something as a warning, never an error', async () => {
		const lines = captureLogs()
		await get(ACCOUNT, '/chats/chat_9999')
		expect(lines).toEqual([{ kind: 'command', name: 'chats.get', account: ACCOUNT, outcome: 'error', durationMs: expect.any(Number), error: { code: 'not_found', message: 'there is no such chat: take the id from a chat list or a search result' } }])
		expect(lines.methods).toEqual(['warn'])
		vi.restoreAllMocks()
	})
})
