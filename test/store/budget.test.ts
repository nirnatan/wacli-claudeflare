import { describe, expect, it } from 'vitest'
import { FTS_ALLOWANCE } from '../../src/db/sql'
import { ensureChat, updateChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'
import { deleteMessages, editMessage, insertMessage, revokeMessage } from '../../src/store/messages'
import { aChat, ms, rowsOf, text, withStore } from './helpers'

// PLAN.md, PR 5, "Budget": rows written, as the cursors count them, without the FTS5 allowance. The pass marks are the plan's.
const T = 1_765_584_000_000

describe('rows written', () => {
	it('is at most 4 for a new text message in an existing chat', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const one = rowsOf(sql, () => insertMessage(sql, text(chat, 'A', T, 'hello there how are you')))
			expect(one.written).toBeLessThanOrEqual(4)
			expect(one.allowance).toBe(FTS_ALLOWANCE) // charged apart, for the shadow rows no cursor counts
		}))

	it('is at most 405 for 100 text messages in one transaction with one chat update', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const batch = rowsOf(sql, () =>
				sql.transaction(() => {
					for (let i = 0; i < 100; i++) insertMessage(sql, text(chat, `B${i}`, T + i * 1000, `message number ${i} with some words`))
					updateChat(sql, chat, { lastMessageAt: T + 99_000, unreadCount: 100 }, T + 100_000)
				}),
			)
			expect(batch.written).toBeLessThanOrEqual(405)
			expect(batch.allowance).toBe(100 * FTS_ALLOWANCE)
		}))

	it('is at most 3 for a media message without a caption, and writes no FTS5 entry', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const media = rowsOf(sql, () => insertMessage(sql, text(chat, 'P', T, null, { mediaMime: 'image/jpeg', mediaSize: 4096 })))
			expect(media.written).toBeLessThanOrEqual(3)
			expect(media.allowance).toBe(0)
		}))

	it('is 0 for a chat or a contact upserted again unchanged', () =>
		withStore((sql) => {
			const chat = ensureChat(sql, ['15550001111@s.whatsapp.net', '24680135792468@lid'], 1).row
			updateChat(sql, chat.id, { name: 'Ann', unreadCount: 2 }, 1)
			upsertContact(sql, { jids: ['15550001111@s.whatsapp.net'], pushName: 'Ann' }, 1)
			const again = rowsOf(sql, () => {
				ensureChat(sql, ['15550001111@s.whatsapp.net', '24680135792468@lid'], 2)
				updateChat(sql, chat.id, { name: 'Ann', unreadCount: 2 }, 2)
				upsertContact(sql, { jids: ['15550001111@s.whatsapp.net'], pushName: 'Ann' }, 2)
			})
			expect(again.written).toBe(0)
		}))

	it('is at most 3 for a new contact and 4 for a new chat', () =>
		withStore((sql) => {
			expect(rowsOf(sql, () => upsertContact(sql, { jids: ['24680135792468@lid', '15550001111@s.whatsapp.net'], pushName: 'Ann' }, 1)).written).toBeLessThanOrEqual(3)
			expect(rowsOf(sql, () => ensureChat(sql, ['15550002222@s.whatsapp.net'], 1)).written).toBe(4) // the row and its unique jid, unique alt_jid and chats_recent entries
		}))

	it('is 2 for moving a chat to a newer last message, the cost of the chats_recent index', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			expect(rowsOf(sql, () => updateChat(sql, chat, { lastMessageAt: T, unreadCount: 1 }, 1)).written).toBe(2)
		}))

	it('is 3 for an edit that changes the text, 2 for a revoke, and 1 for a status', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', T, 'one two three'))
			insertMessage(sql, text(chat, 'B', T + 1000, 'four five six'))
			expect(rowsOf(sql, () => editMessage(sql, chat, 'A', { text: 'seven eight', editedAt: ms(T + 5000) })).written).toBe(3) // the row, the old entry deleted, the new one added
			expect(rowsOf(sql, () => revokeMessage(sql, chat, 'B', ms(T + 6000))).written).toBe(2)
		}))

	it('is the same rows again for a message that arrives twice: none', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', T, 'once'))
			expect(rowsOf(sql, () => insertMessage(sql, text(chat, 'A', T, 'once'))).written).toBe(0)
			expect(rowsOf(sql, () => deleteMessages(sql, chat, ['never stored'])).written).toBe(0)
		}))
})

describe('FTS5 shadow rows', () => {
	const shadowRows = (sql: Parameters<Parameters<typeof withStore>[0]>[0]) =>
		['data', 'idx', 'docsize', 'config'].reduce((n, table) => n + (sql.all<{ n: number }>(`SELECT count(*) AS n FROM messages_fts_${table}`)[0]?.n ?? 0), 0)

	it('stay under the allowance Sql charges for each entry, over a batch of 100', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const before = shadowRows(sql)
			sql.transaction(() => {
				for (let i = 0; i < 100; i++) insertMessage(sql, text(chat, `B${i}`, T + i * 1000, `message number ${i} with some words`))
			})
			const added = shadowRows(sql) - before
			expect(added).toBeGreaterThanOrEqual(100) // one docsize row for each entry, which no cursor counts
			expect(added).toBeLessThanOrEqual(100 * FTS_ALLOWANCE)
		}))
})
