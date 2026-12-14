import { it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../src/db/sql'
import { ensureChat, fillChatJids, listChats, updateChat } from '../src/store/chats'
import { fillContactJids, upsertContact } from '../src/store/contacts'
import { deleteChat, deleteChatMessages, deleteMessages, editMessage, insertMessage, listMessages, revokeMessage } from '../src/store/messages'
import { ensureStoreSchema } from '../src/store/schema'
import { searchMessages } from '../src/store/search'
import type { ChatId, EpochMs } from '../src/store/types'
import { ingest } from '../src/ingest/ingest'
import { shapedMessage } from './store/baileys-messages'
import { bulkMessages } from './store/helpers'

// The numbers PLAN.md records for PR 5: rows written per case, FTS5 shadow rows, rows read and time on 100,000 messages, bytes per message.
// Copy to test/spike-store-budget.test.ts, run with --disable-console-intercept, and read the STORE_BUDGET line (README.md has the command).
const T = 1_765_584_000_000
const ms = (value: number) => value as EpochMs
const stub = (label: string) => env.ACCOUNT.getByName(`${label}-${crypto.randomUUID()}`)
const fresh = <R>(label: string, body: (sql: Sql, storage: DurableObjectStorage) => R) =>
	runInDurableObject(stub(label), (_instance, state) => {
		const sql = new Sql(state.storage)
		ensureStoreSchema(sql)
		return body(sql, state.storage)
	})
const shadowRows = (storage: DurableObjectStorage): number =>
	['data', 'idx', 'docsize', 'config'].reduce((n, t) => n + storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM messages_fts_${t}`).one().n, 0)

it('measures the store', async () => {
	const out: Record<string, unknown> = {}

	out.rowsWritten = await fresh('writes', (sql) => {
		const r: Record<string, number> = {}
		const m = (label: string, body: () => unknown) => {
			const before = sql.counts
			body()
			r[label] = sql.counts.written - before.written
		}
		m('schema, run again', () => ensureStoreSchema(sql))
		for (const table of ['messages_fts', 'messages', 'chats', 'contacts']) sql.run(`DROP TABLE ${table}`)
		m('schema, first run', () => ensureStoreSchema(sql))
		const chat = ensureChat(sql, ['15550001111@s.whatsapp.net'], 1).row.id
		m('new chat', () => ensureChat(sql, ['15550002222@s.whatsapp.net'], 1))
		m('new chat, with both forms', () => ensureChat(sql, ['24680135792468@lid', '15550003333@s.whatsapp.net'], 1))
		m('text message, existing chat', () => insertMessage(sql, { chatId: chat, waId: 'A', fromMe: false, ts: ms(T), kind: 'text', text: 'hello there how are you', source: 'live' }))
		m('media message without caption', () => insertMessage(sql, { chatId: chat, waId: 'B', fromMe: false, ts: ms(T + 1000), kind: 'image', source: 'live' }))
		m('the same message again', () => insertMessage(sql, { chatId: chat, waId: 'A', fromMe: false, ts: ms(T), kind: 'text', text: 'hello there how are you', source: 'live' }))
		m('chat update moving chats_recent', () => updateChat(sql, chat, { lastMessageAt: T, unreadCount: 1 }, 2))
		m('the same chat update again', () => updateChat(sql, chat, { lastMessageAt: T, unreadCount: 1 }, 3))
		m('new contact, both forms', () => upsertContact(sql, { jids: ['24680135792468@lid', '15550003333@s.whatsapp.net'], pushName: 'Ann' }, 1))
		m('the same contact again', () => upsertContact(sql, { jids: ['24680135792468@lid', '15550003333@s.whatsapp.net'], pushName: 'Ann' }, 2))
		m('edit', () => editMessage(sql, chat, 'A', { text: 'a new text', editedAt: ms(T + 5000) }))
		m('revoke', () => revokeMessage(sql, chat, 'A', ms(T + 6000)))
		m('100 text messages + one chat update, one transaction', () =>
			sql.transaction(() => {
				for (let i = 0; i < 100; i++) insertMessage(sql, { chatId: chat, waId: `N${i}`, fromMe: false, ts: ms(T + 10_000 + i * 1000), kind: 'text', text: `message number ${i} with some words`, source: 'live' })
				updateChat(sql, chat, { lastMessageAt: T + 110_000, unreadCount: 100 }, 4)
			}),
		)
		m('delete one text message', () => deleteMessages(sql, chat, ['N0']))
		m('delete the chat\'s 100 other messages (99 with text)', () => deleteChatMessages(sql, chat))
		const other = ensureChat(sql, ['15550004444@s.whatsapp.net'], 1).row.id
		for (let i = 0; i < 10; i++) insertMessage(sql, { chatId: other, waId: `D${i}`, fromMe: false, ts: ms(T + i * 1000), kind: 'text', text: `message ${i}`, source: 'live' })
		m('delete a chat of 10 text messages', () => deleteChat(sql, other))
		m('unread count by a delta', () => updateChat(sql, chat, { unreadCount: (n) => n + 1 }, 5))
		ensureChat(sql, ['15550005555@s.whatsapp.net'], 1)
		upsertContact(sql, { jids: ['15550005555@s.whatsapp.net'] }, 1)
		m('lid-mapping fill, chat', () => fillChatJids(sql, { lid: '11223344556677@lid', pn: '15550005555@s.whatsapp.net' }, 6))
		m('lid-mapping fill, contact', () => fillContactJids(sql, { lid: '11223344556677@lid', pn: '15550005555@s.whatsapp.net' }, 6))
		m('lid-mapping fill again', () => [fillChatJids(sql, { lid: '11223344556677@lid', pn: '15550005555@s.whatsapp.net' }, 7), fillContactJids(sql, { lid: '11223344556677@lid', pn: '15550005555@s.whatsapp.net' }, 7)])
		r['FTS5 allowance charged by Sql in total'] = sql.counts.ftsAllowance
		return r
	})

	// Shadow rows: the FTS5 tables' own rows, which cursor.rowsWritten does not count. One event at a time, and 100 in a transaction.
	const single = await (async () => {
		const name = `shadow-${crypto.randomUUID()}`
		const run = <R>(body: (sql: Sql, storage: DurableObjectStorage) => R) => runInDurableObject(env.ACCOUNT.getByName(name), (_i, state) => body(new Sql(state.storage), state.storage))
		const chat = await run((sql) => {
			ensureStoreSchema(sql)
			return ensureChat(sql, ['15550001111@s.whatsapp.net'], 1).row.id
		})
		const before = await run((_sql, storage) => shadowRows(storage))
		for (let i = 0; i < 100; i++) await run((sql) => insertMessage(sql, { chatId: chat, waId: `S${i}`, fromMe: false, ts: ms(T + i * 1000), kind: 'text', text: `message number ${i} with some words`, source: 'live' }))
		return (await run((_sql, storage) => shadowRows(storage))) - before
	})()
	const batch = await fresh('shadow-batch', (sql, storage) => {
		const chat = ensureChat(sql, ['15550001111@s.whatsapp.net'], 1).row.id
		const before = shadowRows(storage)
		sql.transaction(() => {
			for (let i = 0; i < 100; i++) insertMessage(sql, { chatId: chat, waId: `S${i}`, fromMe: false, ts: ms(T + i * 1000), kind: 'text', text: `message number ${i} with some words`, source: 'live' })
		})
		return shadowRows(storage) - before
	})
	out.shadowRowsPer100Messages = { oneEventEach: single, oneTransaction: batch, allowanceCharged: 200 }

	// Rows read and time, on 100,000 messages in 1,000 chats (one chat holds 10,000), a word in 20,000.
	out.reads = await fresh('reads', (sql) => {
		const hash = (i: number) => Math.imul(i, 2654435761) >>> 0
		const chats = Array.from({ length: 1000 }, (_, i) => ensureChat(sql, [`${15550000000 + i}@s.whatsapp.net`], 1).row.id)
		const chatOf = (i: number): ChatId => (i % 10 === 0 ? chats[0] : chats[1 + (hash(i) % 999)]) as ChatId
		bulkMessages(sql, chatOf, 100_000, (i) => (hash(i + 7) % 5 === 0 ? `the quick needle ${i}` : `ordinary words number ${i}`))
		sql.run('UPDATE chats SET last_message_at = (SELECT max(ts) FROM messages WHERE chat_id = chats.id)')
		const big = chats[0] as ChatId
		const small = chats[5] as ChatId
		const r: Record<string, unknown> = { databaseBytes: sql.databaseSize }
		const m = (label: string, body: () => { items: unknown[] }) => {
			const before = sql.counts.read
			const start = performance.now()
			let items = 0
			for (let i = 0; i < 10; i++) items = body().items.length
			r[label] = { rowsRead: (sql.counts.read - before) / 10, items, msPerCall: Math.round(((performance.now() - start) / 10) * 100) / 100 }
		}
		m('page of 50 messages, chat of 10,000', () => listMessages(sql, { chatId: big, after: null, limit: 50 }))
		m('page of 50 messages, chat of about 90', () => listMessages(sql, { chatId: small, after: null, limit: 50 }))
		m('page of 50 chats of 1,000', () => listChats(sql, { after: null, limit: 50 }))
		m('search "needle" (20,000 matches), no filter', () => searchMessages(sql, { query: 'needle', chatId: null, after: null, limit: 50 }))
		m('search "needle", chat of 10,000 (2,000 matches)', () => searchMessages(sql, { query: 'needle', chatId: big, after: null, limit: 50 }))
		m('search "needle", chat of about 90 (about 18 matches)', () => searchMessages(sql, { query: 'needle', chatId: small, after: null, limit: 50 }))
		m('search "quick needle", chat of 10,000', () => searchMessages(sql, { query: 'quick needle', chatId: big, after: null, limit: 50 }))
		m('search for a rare word', () => searchMessages(sql, { query: 'number 77777', chatId: null, after: null, limit: 50 }))
		return r
	})

	// Storage: 1,000 messages of the shapes a chat holds, through ingest, with and without the encoded payload.
	const bytes = (raw: 'all' | 'none') =>
		fresh('storage', (sql) => {
			const maps = (from: number) => Array.from({ length: 100 }, (_, i) => shapedMessage(from + i, T + (from + i) * 1000))
			ingest(sql, { 'messages.upsert': { type: 'notify', messages: maps(0) } }, { receivedAt: T + 2_000_000, me: [], history: { messages: 0, rows: 0 }, raw })
			const empty = sql.databaseSize
			for (let from = 100; from < 1000; from += 100) ingest(sql, { 'messages.upsert': { type: 'notify', messages: maps(from) } }, { receivedAt: T + 2_000_000, me: [], history: { messages: 0, rows: 0 }, raw })
			return { bytesPerMessage: (sql.databaseSize - empty) / 900, rawPayloadBytes: sql.all<{ n: number }>('SELECT coalesce(sum(length(raw)), 0) / 1000.0 AS n FROM messages')[0]?.n }
		})
	const lean = await bytes('none')
	const full = await bytes('all')
	out.storage = { withoutRaw: lean.bytesPerMessage, withRaw: full.bytesPerMessage, rawPayload: full.rawPayloadBytes, daysTo1GBAt10000PerDay: { withoutRaw: 1024 ** 3 / lean.bytesPerMessage / 10_000, withRaw: 1024 ** 3 / full.bytesPerMessage / 10_000 } }

	console.log('STORE_BUDGET', JSON.stringify(out, null, 1))
}, 120_000)
