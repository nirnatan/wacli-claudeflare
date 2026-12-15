import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import { ensureChat, listChats } from '../../src/store/chats'
import { listMessages } from '../../src/store/messages'
import { ensureStoreSchema } from '../../src/store/schema'
import { searchMessages } from '../../src/store/search'
import type { ChatId } from '../../src/store/types'
import { bulkMessages, rowsOf } from './helpers'

// PLAN.md, PR 5, "Budget: rows read": 100,000 messages in 1,000 chats, one chat with 10,000 of them, and a word in 20,000.
const hash = (i: number) => Math.imul(i, 2654435761) >>> 0

const name = `reads-${crypto.randomUUID()}`
let big: ChatId
let small: ChatId

beforeAll(async () => {
	await runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => {
		const sql = new Sql(state.storage)
		ensureStoreSchema(sql)
		const chats = Array.from({ length: 1000 }, (_, i) => ensureChat(sql, [`${15550000000 + i}@s.whatsapp.net`], 1).row.id)
		const chatOf = (i: number): ChatId => (i % 10 === 0 ? chats[0] : chats[1 + (hash(i) % 999)]) as ChatId
		bulkMessages(sql, chatOf, 100_000, (i) => (hash(i + 7) % 5 === 0 ? `the quick needle ${i}` : `ordinary words number ${i}`))
		sql.run('UPDATE chats SET last_message_at = (SELECT max(ts) FROM messages WHERE chat_id = chats.id)')
		big = chats[0] as ChatId
		small = chats[5] as ChatId
	})
}, 60_000)

// The fixture lives in the object that built it, so every read runs inside it, with its own counters.
const inObject = <T>(body: (sql: Sql) => T): Promise<T> => runInDurableObject(env.ACCOUNT.getByName(name), (_instance, state) => body(new Sql(state.storage)))

describe('rows read on 100,000 messages', () => {
	it('has the fixture the budget asks for', () =>
		inObject((sql) => {
			expect(sql.all<{ n: number }>("SELECT count(*) AS n FROM messages WHERE text LIKE '%needle%'")[0]?.n).toBeGreaterThanOrEqual(19_000)
			expect(sql.all<{ n: number }>('SELECT count(*) AS n FROM messages')[0]?.n).toBe(100_000)
		}))

	it('is at most 60 for a page of 50 messages in a chat, a big chat or a small one', () =>
		inObject((sql) => {
			for (const chatId of [big, small]) {
				const page = rowsOf(sql, () => listMessages(sql, { chatId, after: null, since: null, limit: 50 }))
				expect(page.value.items).toHaveLength(50)
				expect(page.read).toBeLessThanOrEqual(60)
			}
		}))

	it('is at most 60 for a page of 50 chats', () =>
		inObject((sql) => {
			const page = rowsOf(sql, () => listChats(sql, { after: null, limit: 50 }))
			expect(page.value.items).toHaveLength(50)
			expect(page.read).toBeLessThanOrEqual(60)
		}))

	it('is at most 2,100 for a search for a word in 20,000 messages with limit 50, with and without a chat filter', () =>
		inObject((sql) => {
			for (const chatId of [null, big, small]) {
				const page = rowsOf(sql, () => searchMessages(sql, { query: 'needle', chatId, after: null, limit: 50 }))
				expect(page.value.items.length).toBeGreaterThan(0)
				expect(page.read).toBeLessThanOrEqual(2_100)
			}
		}))

	it('reads about the rows it returns for a search, whatever the word or chat', () =>
		inObject((sql) => {
			const filtered = rowsOf(sql, () => searchMessages(sql, { query: 'needle', chatId: big, after: null, limit: 50 }))
			expect(filtered.read).toBeLessThanOrEqual(110) // 51 matches and their 50 rows
			const sparse = rowsOf(sql, () => searchMessages(sql, { query: 'needle', chatId: small, after: null, limit: 50 }))
			expect(sparse.read).toBeLessThanOrEqual(2 * sparse.value.items.length + 2)
			expect(rowsOf(sql, () => searchMessages(sql, { query: 'number 77777', chatId: null, after: null, limit: 50 })).read).toBeLessThanOrEqual(4)
		}))

	it('finds the same messages in a chat as a scan of the chat does', () =>
		inObject((sql) => {
			const expected = sql.all<{ id: number }>("SELECT id FROM messages WHERE chat_id = ? AND text LIKE '%needle%' ORDER BY id DESC LIMIT 50", big).map((r) => r.id)
			expect(searchMessages(sql, { query: 'needle', chatId: big, after: null, limit: 50 }).items.map((m) => m.id)).toEqual(expected)
		}))

	it('takes under 100 ms for a search in a chat', () =>
		inObject((sql) => {
			for (const chatId of [big, small]) {
				const start = performance.now()
				for (let i = 0; i < 5; i++) searchMessages(sql, { query: 'quick needle', chatId, after: null, limit: 50 })
				expect((performance.now() - start) / 5).toBeLessThan(100)
			}
		}))
})
