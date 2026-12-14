import { describe, expect, it } from 'vitest'
import { ANN, keyOf, message, receiptUpdate, run, Status, upsert } from '../fixtures/events'
import type { Sql } from '../../src/db/sql'
import { withStore } from '../store/helpers'

// PLAN.md, PR 6, "Budget": rows written per stored message through ingest, in a 100-message map. Pass: at most 4.1 counted per text message.
const senders = (n: number) => Array.from({ length: n }, (_, i) => `1555000${String(3000 + i)}@s.whatsapp.net`)

/** `count` text messages spread over `chats` chats, with the contact update and the unread update Baileys emits for each message. */
const map = (chats: string[], count: number) => ({
	...upsert(...Array.from({ length: count }, (_, i) => message({ id: `M${i}`, chat: chats[i % chats.length], at: 10 + i, text: `message number ${i} with some words`, pushName: `Name ${i % chats.length}` }))),
	'chats.update': chats.map((id) => ({ id, conversationTimestamp: 10 + count, unreadCount: Math.ceil(count / chats.length) })),
	'contacts.update': chats.map((id, i) => ({ id, notify: `Name ${i}` })),
})

const measure = (sql: Sql, chats: string[], count: number, existing: boolean) => {
	if (existing) run(sql, { ...upsert(...chats.map((id, i) => message({ id: `S${i}`, chat: id, text: 'first', pushName: `Name ${i}` }))), 'contacts.update': chats.map((id, i) => ({ id, notify: `Name ${i}` })) })
	const before = sql.counts
	const result = run(sql, map(chats, count))
	const written = sql.counts.written - before.written
	return { written, perMessage: written / count, result }
}

describe('rows written per text message, 100 in one map', () => {
	it.each([1, 3, 5])('passes the mark of 4.1 when the messages go to %i existing chats: 400 for the messages and 2 for each chat', async (n) => {
		const m = await withStore((sql) => measure(sql, senders(n), 100, true))
		expect(m.result.messagesStored).toBe(100)
		expect(m.written).toBe(400 + 2 * n) // 4 for a message; 2 for a chat, whose row and chats_recent entry move once; 0 for each unchanged contact
		expect(m.perMessage).toBeLessThanOrEqual(4.1)
		expect(m.result.rowsWritten).toBe(m.written + 100 * 2) // and the FTS5 allowance, 2 for each message with text
	})

	it('passes the mark only up to 5 chats a map: 10 chats are 4.2, and the arithmetic says why', async () => {
		const m = await withStore((sql) => measure(sql, senders(10), 100, true))
		expect(m.written).toBe(420)
		expect(m.perMessage).toBeGreaterThan(4.1)
	})

	it('costs 4 more for each new chat and 3 for each new contact, which a map of mostly new chats cannot hide', async () => {
		const m = await withStore((sql) => {
			const chats = senders(10)
			run(sql, upsert(...chats.slice(0, 5).map((id, i) => message({ id: `S${i}`, chat: id, text: 'first' })))) // 5 chats exist, no contact does
			return measure(sql, chats, 100, false)
		})
		expect(m.written).toBe(400 + 2 * 10 + 4 * 5 + 3 * 10)
	})

	it('writes nothing for the same map again', async () => {
		const rows = await withStore((sql) => {
			measure(sql, senders(3), 100, true)
			return run(sql, map(senders(3), 100)).rowsWritten
		})
		expect(rows).toBe(0)
	})
})

// PLAN.md, "Free tier budget": budget rows are what `rowsWritten` reports, the cursors' rows plus 2 for each FTS5 entry.
describe('budget rows when maps are as Baileys flushes them', () => {
	const existing = (sql: Sql, chats: string[]) => run(sql, { ...upsert(...chats.map((id, i) => message({ id: `S${i}`, chat: id, text: 'first', pushName: `Name ${i}` }))), 'contacts.update': chats.map((id, i) => ({ id, notify: `Name ${i}` })) })

	it('is 8 a message when each map holds one message, as outside the offline catch-up: 100 maps to 30 existing chats cost 800, 600 of them counted', () =>
		withStore((sql) => {
			const chats = senders(30)
			existing(sql, chats)
			const before = sql.counts.written
			let rows = 0
			for (let i = 0; i < 100; i++) {
				const chat = chats[i % 30]!
				rows += run(sql, { ...upsert(message({ id: `L${i}`, chat, at: 100 + i, text: `live message ${i} with some words`, pushName: `Name ${i % 30}` })), 'contacts.update': [{ id: chat, notify: `Name ${i % 30}` }] }).rowsWritten
			}
			expect(rows).toBe(800) // 4 for the message, 2 for its FTS5 entry, 2 for its chat's one update
			expect(sql.counts.written - before).toBe(600)
		}))

	it('is 1 for a receipt that raises a message we sent, and 0 for one that does not', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'S', fromMe: true, text: 'sent', status: Status.SERVER_ACK })))
			expect(run(sql, { 'messages.update': [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 10)] }).rowsWritten).toBe(1)
			expect(run(sql, { 'messages.update': [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 11)] }).rowsWritten).toBe(0)
		}))

	it('is 705 for one busy map: 100 messages to 30 chats, 5 of them new, with 5 new contacts and 10 changed push names', () =>
		withStore((sql) => {
			const chats = senders(30)
			existing(sql, chats.slice(0, 25))
			const result = run(sql, {
				...upsert(...Array.from({ length: 100 }, (_, i) => message({ id: `B${i}`, chat: chats[i % 30], at: 100 + i, text: `busy message ${i} with words` }))),
				'contacts.update': chats.map((id, i) => ({ id, notify: i < 10 ? `New name ${i}` : `Name ${i}` })),
			})
			expect(result.messagesStored).toBe(100)
			expect(result.rowsWritten).toBe(400 + 200 + 2 * 30 + 4 * 5 + 3 * 5 + 10)
		}))
})
