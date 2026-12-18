import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import { commandNamed } from '../../src/commands/registry'
import type { CommandName } from '../../src/commands/registry'
import type { CommandContext } from '../../src/commands/define'
import { ensureChat, updateChat } from '../../src/store/chats'
import { chatKey, messageKey, sinceCursor } from '../../src/store/ids'
import { SINCE_SCAN_ROWS } from '../../src/store/messages'
import { ensureStoreSchema } from '../../src/store/schema'
import type { ChatId, GroupMeta, MessageId } from '../../src/store/types'
import type { Session } from '../../src/wa/session'
import { bulkMessages } from '../store/helpers'

// PLAN.md, PR 8, "Free tier budget": rows read by each read command on 100,000 messages in 1,000 chats, 1,000 contacts and a group of 256.
const BASE = 1_735_689_600 // the second of message 0, as bulkMessages writes it
const since = (afterBase: number): string => new Date((BASE + afterBase) * 1_000).toISOString()
/** The inbox cursor just under the 400 heavy messages, which are dated after the 100,000 others, so a page starts at the newest of those that spread over 1,000 chats. */
const belowHeavy = sinceCursor.encode(((BASE + 100_000) * 1_000_000) as MessageId)
const hash = (i: number) => Math.imul(i, 2654435761) >>> 0
const pn = (i: number) => `${15550000000 + i}@s.whatsapp.net`
const GROUP = '120363000000000001@g.us'

const name = `read-budget-${crypto.randomUUID()}`
let group: ChatId
let dm: ChatId
let heavy: ChatId // 400 messages, each quoting the one 200 before it and carrying 50 reactions in 5 emojis, one of them the owner's
let crowd: ChatId // a group of 1,024 members, each with a LID and a phone number
let lastMessage: number

beforeAll(async () => {
	await runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => {
		const sql = new Sql(state.storage)
		ensureStoreSchema(sql)
		const members = Array.from({ length: 256 }, (_, i) => pn(i))
		group = ensureChat(sql, [GROUP], 1).row.id
		const dms = Array.from({ length: 999 }, (_, i) => ensureChat(sql, [pn(i)], 1).row.id)
		dm = dms[5] as ChatId
		sql.run(`INSERT INTO contacts (pn, push_name, updated_at) SELECT value ->> 0, value ->> 1, 1 FROM json_each(?)`, JSON.stringify(Array.from({ length: 1000 }, (_, i) => [pn(i), `Person ${i}`])))
		const chatOf = (i: number): ChatId => (i % 10 === 0 ? group : (dms[hash(i) % 999] as ChatId))
		bulkMessages(sql, chatOf, 100_000, (i) => (hash(i + 7) % 5 === 0 ? `the quick needle ${i}` : `ordinary words number ${i}`))
		sql.run("UPDATE messages SET sender_jid = '1555000' || printf('%04d', id % 30) || '@s.whatsapp.net' WHERE chat_id = ?", group) // 30 senders, all in the group
		sql.run("UPDATE messages SET quoted_wa_id = 'B' || (CAST(substr(wa_id, 2) AS INTEGER) - 10) WHERE chat_id = ? AND CAST(substr(wa_id, 2) AS INTEGER) % 50 = 0 AND CAST(substr(wa_id, 2) AS INTEGER) > 0", group)
		sql.run(`UPDATE messages SET reactions = '[{"key":{"fromMe":false,"participant":"15550000007@s.whatsapp.net","id":"R"},"text":"👍","senderTimestampMs":1}]' WHERE chat_id = ? AND id % 7 = 0`, group)
		sql.run('UPDATE chats SET last_message_at = (SELECT max(ts) FROM messages WHERE chat_id = chats.id)')
		sql.run('UPDATE chats SET unread_count = 1 WHERE id % 100 = 3') // 10 chats with something unread
		sql.run("UPDATE messages SET from_me = 1 WHERE id >= ? AND CAST(substr(wa_id, 2) AS INTEGER) % 10 IN (3, 7)", (BASE + 99_600) * 1_000_000) // 2 of every 10 of the last 400 are the owner's, none in the group
		const meta: GroupMeta = { subject: 'Big group', description: null, owner: members[0] as string, addressingMode: null, participants: members.map((jid, i) => ({ jid, altJid: null, admin: i === 0 ? 'superadmin' : null })) }
		updateChat(sql, group, { name: 'Big group', groupMeta: meta }, 2)
		lastMessage = (sql.all<{ id: number }>('SELECT max(id) AS id FROM messages')[0] as { id: number }).id
		heavy = ensureChat(sql, ['120363000000000002@g.us'], 1).row.id
		const EMOJIS = ['👍', '❤️', '😂', '🙏', '😮']
		const reactions = (i: number) => JSON.stringify(Array.from({ length: 50 }, (_, j) => ({ key: j === 0 ? { fromMe: true, id: 'R0' } : { fromMe: false, participant: pn((i * 49 + j) % 1_000), id: `R${j}` }, text: EMOJIS[j % 5], senderTimestampMs: 1 })))
		const heavyRows = Array.from({ length: 400 }, (_, i) => [(1_800_000_000 + i) * 1_000_000, `H${i}`, (1_800_000_000 + i) * 1000, pn(i % 30), i >= 200 ? `H${i - 200}` : null, reactions(i)]) // reactors spread over all 1,000 contacts, as in a real group, and the owner among them
		sql.run(
			`INSERT INTO messages (id, chat_id, wa_id, from_me, ts, kind, text, sender_jid, quoted_wa_id, reactions, source)
			SELECT value ->> 0, ?, value ->> 1, 0, value ->> 2, 'text', 'a reply', value ->> 3, value ->> 4, value ->> 5, 'live' FROM json_each(?)`,
			heavy,
			JSON.stringify(heavyRows),
		)
		crowd = ensureChat(sql, ['120363000000000003@g.us'], 1).row.id
		const crowdMeta: GroupMeta = { subject: 'Crowd', description: null, owner: null, addressingMode: 'lid', participants: Array.from({ length: 1_024 }, (_, i) => ({ jid: `${30000000000000 + i}@lid`, altJid: pn(i), admin: null })) }
		updateChat(sql, crowd, { name: 'Crowd', groupMeta: crowdMeta }, 2)
	})
}, 120_000)

const inObject = <T>(body: (sql: Sql) => Promise<T>): Promise<T> => runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => body(new Sql(state.storage)))

/** The whole command, parameters and all, as the router calls it, counted by the same `Sql` the account has. */
const measure = async (sql: Sql, command: CommandName, params: object) => {
	const context = { sql, modes: { mode: 'read-only' }, scopes: new Set(['read']), session: undefined as unknown as Session, sync: { status: () => ({ lastSuccessAt: 1 }) } } as unknown as CommandContext
	const before = sql.counts.read
	const result = (await commandNamed(command).execute(context, params)) as { items?: unknown[]; people?: unknown[]; groups?: unknown[] }
	const returned = result.items?.length ?? (result.people && result.groups ? result.people.length + result.groups.length : 1)
	return { read: sql.counts.read - before, returned, bytes: new TextEncoder().encode(JSON.stringify(result)).byteLength }
}

// Each mark is the figure measured on this fixture (2026-12-14, local workerd), so a change that reads more fails here and must say why in
// PLAN.md ("Read responses"); one that reads less lowers the mark. A name costs about 3 rows: the JSON list's row, the
// index entry and the contact row, so a page of chats reads 4 rows a chat and a search that spreads over many chats about 8 a hit. Rows written
// are the Free plan's binding limit (100,000 a day) and rows read are not (5,000,000), so storing names on the chat row, which saves reads and
// costs a write whenever a name changes, was not done.
const MARKS: [label: string, command: CommandName, params: () => object, returned: number, atMost: number][] = [
	['a page of 50 chats', 'chats.list', () => ({ limit: 50 }), 50, 199],
	['the 3 groups among 1,002 chats', 'chats.list', () => ({ kind: 'group', limit: 50 }), 3, 1_002],
	['a one-to-one chat', 'chats.get', () => ({ chat: chatKey(dm) }), 1, 5],
	['a group of 256 members, without the members', 'chats.get', () => ({ chat: chatKey(group) }), 1, 1],
	['a group of 1,024 members, without the members', 'chats.get', () => ({ chat: chatKey(crowd) }), 1, 1],
	['a group of 256 members, each named, when asked', 'chats.get', () => ({ chat: chatKey(group), members: true }), 1, 770],
	['a group of 1,024 members, each with both forms, when asked', 'chats.get', () => ({ chat: chatKey(crowd), members: true }), 1, 5_097],
	['a phone number', 'chats.lookup', () => ({ phone: '15550000005' }), 1, 13],
	['50 messages of a group with 30 senders, quotes and reactions', 'messages.list', () => ({ chat: chatKey(group), limit: 50 }), 50, 95],
	['50 messages of a one-to-one chat', 'messages.list', () => ({ chat: chatKey(dm), limit: 50 }), 50, 56],
	['the group\'s messages since a time: 50 of its last 100', 'messages.list', () => ({ chat: chatKey(group), since: since(99_000), limit: 50 }), 50, 92], // the window costs no row: the same page without `since` reads 92 too
	['the group\'s 10 messages since a time, all on one page', 'messages.list', () => ({ chat: chatKey(group), since: since(99_900), limit: 50 }), 10, 28],
	['a chat with nothing since a time', 'messages.list', () => ({ chat: chatKey(group), since: since(500_000_000) }), 0, 2],
	['50 hits for a word in 20,000 messages of 1,000 chats', 'messages.search', () => ({ query: 'needle', limit: 50 }), 50, 387],
	['50 hits in the group', 'messages.search', () => ({ query: 'needle', chat: chatKey(group), limit: 50 }), 50, 148],
	['the 20 hits in a one-to-one chat', 'messages.search', () => ({ query: 'needle', chat: chatKey(dm), limit: 50 }), 20, 48],
	['one message', 'messages.get', () => ({ message: messageKey(lastMessage as never) }), 1, 8],
	['a name that one of 1,000 contacts has', 'chats.find', () => ({ name: 'person 998' }), 1, 2_002],
	['a group by its name', 'chats.find', () => ({ name: 'big group' }), 1, 2_002],
	['a name that 111 of 1,000 contacts have, 50 of them returned', 'chats.find', () => ({ name: 'person 5', limit: 50 }), 50, 2_002],
	['the 10 chats with unread messages among 1,002', 'chats.list', () => ({ unread: true, limit: 50 }), 10, 1_033],
	['the inbox: 50 messages in 50 chats', 'messages.since', () => ({ since: since(99_000), cursor: belowHeavy, limit: 50 }), 50, 338],
	['the inbox with incoming only, when 2 of 10 of the newest are the owner\'s', 'messages.since', () => ({ since: since(99_000), cursor: belowHeavy, incoming: true, limit: 50 }), 50, 345],
	['the inbox, 20 by default', 'messages.since', () => ({ since: since(99_000), cursor: belowHeavy }), 20, 140],
	['the inbox of a window with nothing in it', 'messages.since', () => ({ since: since(500_000_000) }), 0, 2],
	['a page of 50 contacts, each with its chat', 'contacts.list', () => ({ limit: 50 }), 50, 301], // 51 before the chat id: the chats of the page are one statement, about 5 rows a contact
]

describe('rows read on 100,000 messages', () => {
	it.each(MARKS)('reads at most its mark for %s', (_label, command, params, returned, atMost) =>
		inObject(async (sql) => {
			const measured = await measure(sql, command, params())
			expect(measured.returned).toBe(returned)
			expect(measured.read).toBeLessThanOrEqual(atMost)
		}),
	)

	// A list counts reactions and names no reactor: with them named, these pages read 3,803 and 3,023 rows and returned 1,296,203 and 129,833 bytes.
	it.each([
		[200, 200, 893, 95_303],
		[undefined, 20, 173, 9_743],
	])('reads and returns at most its marks for a page (limit %s) of messages with 50 reactions each from many people', (limit, returned, atMost, bytes) =>
		inObject(async (sql) => {
			const measured = await measure(sql, 'messages.list', { chat: chatKey(heavy), limit })
			expect(measured.returned).toBe(returned)
			expect(measured.read).toBeLessThanOrEqual(atMost)
			expect(measured.bytes).toBeLessThanOrEqual(bytes)
		}),
	)

	// The lean answer is the default: the 1,024 members and their names are read and returned only for `members: true`.
	it('returns a group of 1,024 members in 274 bytes (at most 300), and 102,389 bytes with them, and the members only when asked', () =>
		inObject(async (sql) => {
			const lean = await measure(sql, 'chats.get', { chat: chatKey(crowd) })
			const full = await measure(sql, 'chats.get', { chat: chatKey(crowd), members: true })
			expect(lean.bytes).toBeLessThanOrEqual(300)
			expect(full.bytes).toBeGreaterThan(100_000)
			expect(full.bytes).toBeLessThanOrEqual(105_000)
		}))

	it('reads for a name only once for a page, however many rows share it', () =>
		inObject(async (sql) => {
			const one = await measure(sql, 'messages.list', { chat: chatKey(group), limit: 1 })
			const fifty = await measure(sql, 'messages.list', { chat: chatKey(group), limit: 50 })
			expect(fifty.read - one.read).toBeLessThanOrEqual(110) // 49 more messages, and the senders and quotes they add: not a lookup for every message
		}))

	it('pages 20 messages and 20 hits when no limit is given, and 50 chats and contacts', () =>
		inObject(async (sql) => {
			expect((await measure(sql, 'messages.list', { chat: chatKey(group) })).returned).toBe(20)
			expect((await measure(sql, 'messages.search', { query: 'needle' })).returned).toBe(20)
			expect((await measure(sql, 'chats.list', {})).returned).toBe(50)
			expect((await measure(sql, 'contacts.list', {})).returned).toBe(50)
		}))

	it('takes under 500 ms for a page of messages: ten times the live mark, so only a pathological slowdown fails here, under any parallel load', () =>
		inObject(async (sql) => {
			const start = performance.now()
			for (let i = 0; i < 10; i++) await measure(sql, 'messages.list', { chat: chatKey(group), limit: 50 })
			expect((performance.now() - start) / 10).toBeLessThan(500) // PR 8's Perf check holds the 50 ms mark, on the deployed service
		}))
})

describe('the inbox with incoming only, when almost every message is the owner\'s', () => {
	const own = `read-budget-own-${crypto.randomUUID()}`
	let incoming: number[]

	beforeAll(async () => {
		incoming = await runInDurableObject(env.ACCOUNT.getByName(own), (_instance, state) => {
			const sql = new Sql(state.storage)
			ensureStoreSchema(sql)
			const chats = Array.from({ length: 10 }, (_, i) => ensureChat(sql, [pn(i)], 1).row.id)
			bulkMessages(sql, chats, 100_000, (i) => `words ${i}`)
			sql.run("UPDATE messages SET from_me = 1 WHERE CAST(substr(wa_id, 2) AS INTEGER) % 9_973 <> 4_321") // 10 of 100,000 came from someone else
			return sql.all<{ id: number }>('SELECT id FROM messages WHERE from_me = 0 ORDER BY id DESC').map((row) => row.id)
		})
	}, 120_000)

	const page = (cursor?: string) => runInDurableObject(env.ACCOUNT.getByName(own), async (_instance, state) => {
		const sql = new Sql(state.storage)
		const context = { sql, modes: { mode: 'read-only' }, scopes: new Set(['read']), session: undefined as unknown as Session, sync: { status: () => ({ lastSuccessAt: 1 }) } } as unknown as CommandContext
		const result = (await commandNamed('messages.since').execute(context, { incoming: true, limit: 20, ...(cursor ? { cursor } : {}) })) as { items: { id: string }[]; nextCursor: string | null }
		return { read: sql.counts.read, ...result }
	})

	it(`reads at most ${SINCE_SCAN_ROWS} messages a page, and returns a cursor at the last one read even when it found nothing`, async () => {
		expect(incoming).toHaveLength(10)
		const first = await page()
		expect(first.read).toBeLessThanOrEqual(SINCE_SCAN_ROWS + 10) // and the chat and its names for the one message it found
		expect(first.nextCursor).not.toBeNull()
		const empty = await page(sinceCursor.encode((BASE * 1_000_000 + 50_000 * 1_000_000) as MessageId)) // 1,000 messages below this are all the owner's
		expect(empty).toMatchObject({ items: [], nextCursor: expect.any(String) })
		expect(empty.read).toBeLessThanOrEqual(SINCE_SCAN_ROWS + 1)
	})

	it('finds every incoming message exactly once when it pages to the end', async () => {
		const seen: string[] = []
		let cursor: string | undefined
		let pages = 0
		do {
			const next = await page(cursor)
			expect(next.read).toBeLessThanOrEqual(SINCE_SCAN_ROWS + 10)
			seen.push(...next.items.map((item) => item.id))
			cursor = next.nextCursor ?? undefined
			pages++
		} while (cursor)
		expect(seen).toEqual(incoming.map((id) => messageKey(id as MessageId)))
		expect(pages).toBe(101) // 100,000 messages at 1,000 a page, and a last one that reads none: a page that stops at the bound cannot know it read the last
	}, 120_000) // 101 object calls over the 100,000-message fixture; one loaded full run took over 30 s
})
