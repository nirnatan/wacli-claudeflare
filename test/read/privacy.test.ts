import { beforeAll, describe, expect, it, vi } from 'vitest'
import { captureLogs } from '../helpers'
import { get, LONG_TEXT, post, seedReadAccount } from './fixture'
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
]

const failures = (): [string, () => Promise<Response>][] => [
	['an unknown chat', () => get(ACCOUNT, '/chats/chat_SECRETID')],
	['a malformed message id', () => get(ACCOUNT, '/messages/msg_SECRETID')],
	['a foreign cursor', () => get(ACCOUNT, '/contacts?cursor=SECRETCURSOR')],
	['an unknown chat in a search', () => post(ACCOUNT, '/messages/search', { query: 'SECRETWORDS', chat: 'chat_SECRETID' })],
	['a bad phone', () => post(ACCOUNT, '/chats/lookup', { phone: 'SECRET' })],
	['a bad limit', () => get(ACCOUNT, '/chats?limit=SECRET')],
]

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

	it('gives a conversation page its texts whole, where a search cuts them to an excerpt', async () => {
		const listed = await (await get(ACCOUNT, `/chats/${k.group}/messages`)).json<{ items: { id: string; text: string }[] }>()
		expect(listed.items.find((m) => m.id === k.m.long)?.text).toBe(LONG_TEXT) // a conversation page is the conversation: whole texts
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
		expect(written).toHaveLength(calls.filter(([name]) => name !== 'a bad limit').length) // the router refuses a limit before any command runs
		const dump = JSON.stringify(lines)
		expect(dump).not.toMatch(/@(s\.whatsapp\.net|lid|g\.us)/)
		expect(dump).not.toMatch(/\d{7,}/)
		expect(dump).not.toMatch(/picnic|plates|needle|driving|Ann|Bob|Annie|Trip|SECRET/)
		expect(written.map((line) => line.name)).toEqual(expect.arrayContaining(['chats.list', 'chats.get', 'chats.lookup', 'messages.list', 'messages.search', 'messages.get', 'contacts.list']))
		vi.restoreAllMocks()
	})

	it('writes a failure to find something as a warning, never an error', async () => {
		const lines = captureLogs()
		await get(ACCOUNT, '/chats/chat_9999')
		expect(lines).toEqual([{ kind: 'command', name: 'chats.get', account: ACCOUNT, outcome: 'error', durationMs: expect.any(Number), error: { code: 'not_found', message: 'there is no such chat' } }])
		expect(lines.methods).toEqual(['warn'])
		vi.restoreAllMocks()
	})
})
