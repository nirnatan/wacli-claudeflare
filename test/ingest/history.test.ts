import { proto } from 'baileys'
import { describe, expect, it } from 'vitest'
import { findChat } from '../../src/store/chats'
import { findContact } from '../../src/store/contacts'
import { getMessageByKey } from '../../src/store/messages'
import { listMessages } from '../../src/store/messages'
import { ANN, ANN_LID, BOB, chat, contact, message, run } from '../fixtures/events'
import { withStore } from '../store/helpers'

const set = (messages: ReturnType<typeof message>[], over: Record<string, unknown> = {}) => ({
	'messaging-history.set': { chats: [], contacts: [], messages, isLatest: true, syncType: proto.HistorySync.HistorySyncType.RECENT, ...over },
})

const days = (n: number) => Array.from({ length: n }, (_, i) => message({ id: `H${i}`, at: i * 10, text: `history message ${i}` }))

describe('messaging-history.set', () => {
	it('writes contacts and chats first, then the messages as history, with the chat\'s absolute unread count', () =>
		withStore((sql) => {
			const result = run(
				sql,
				set(days(3), {
					contacts: [contact({ id: ANN, name: 'Ann Saved' })],
					chats: [chat({ id: ANN, lidJid: ANN_LID, name: 'Ann', unreadCount: 7, conversationTimestamp: 1_765_584_020, archived: false })],
					lidPnMappings: [{ lid: BOB_LID_FOR_TEST, pn: BOB }],
				}),
			)
			expect(result).toMatchObject({ messagesStored: 3, historyStored: 3, historySkipped: 0, historyStopped: null, failures: 0 })
			expect(findChat(sql, [ANN_LID])?.row).toMatchObject({ jid: ANN, altJid: ANN_LID, name: 'Ann', unreadCount: 7, lastMessageAt: 1_765_584_020_000 }) // history messages add none
			expect(findContact(sql, [ANN])?.row.savedName).toBe('Ann Saved')
			const chatId = findChat(sql, [ANN])!.row.id
			expect(listMessages(sql, { chatId, after: null, limit: 10 }).items.map((m) => [m.waId, m.source])).toEqual([['H2', 'history'], ['H1', 'history'], ['H0', 'history']])
		}))

	it('writes the newest messages first, so that a cap keeps them', () =>
		withStore((sql) => {
			const result = run(sql, set(days(5)), { history: { messages: 2, rows: Number.POSITIVE_INFINITY } })
			expect(result).toMatchObject({ messagesStored: 2, historyStored: 2, historySkipped: 3, historyStopped: 'cap' })
			const chatId = findChat(sql, [ANN])!.row.id
			expect(getMessageByKey(sql, chatId, 'H4')).not.toBeNull()
			expect(getMessageByKey(sql, chatId, 'H3')).not.toBeNull()
			expect(getMessageByKey(sql, chatId, 'H2')).toBeNull()
			expect(run(sql, set(days(5)), { history: { messages: 0, rows: Number.POSITIVE_INFINITY } })).toMatchObject({ messagesStored: 0, historySkipped: 5, historyStopped: 'cap' })
		}))

	it('does not count a message already stored against the cap', () =>
		withStore((sql) => {
			run(sql, set(days(2)))
			const result = run(sql, set(days(4)), { history: { messages: 1, rows: Number.POSITIVE_INFINITY } })
			expect(result).toMatchObject({ messagesStored: 1, historyStored: 1, historySkipped: 3, historyStopped: 'cap' }) // the three after the newest, the two stored already among them
			expect(getMessageByKey(sql, findChat(sql, [ANN])!.row.id, 'H3')).not.toBeNull() // the newest, which was not stored yet
		}))

	it('stops writing messages at the row budget, and still writes the chats and contacts', () =>
		withStore((sql) => {
			const result = run(sql, set(days(20), { chats: [chat({ id: BOB, name: 'Bob' })], contacts: [contact({ id: BOB, notify: 'Bob' })] }), { history: { messages: Number.POSITIVE_INFINITY, rows: 40 } })
			expect(result.historyStopped).toBe('budget')
			expect(result.historyStored).toBeGreaterThan(0)
			expect(result.historyStored).toBeLessThan(20)
			expect(result.historyStored + result.historySkipped).toBe(20)
			expect(result.rowsWritten).toBeLessThan(40 + 10) // the stop is checked before each message, so it overshoots by at most one
			expect(findChat(sql, [BOB])?.row.name).toBe('Bob')
			expect(findContact(sql, [BOB])).not.toBeNull()
		}))

	it('skips what is not a row, and counts a message that is not a message', () =>
		withStore((sql) => {
			const stub = message({ id: 'STATUS', chat: 'status@broadcast', participant: BOB, text: 'a status' })
			const result = run(sql, set([stub, ...days(1), null as never]))
			expect(result).toMatchObject({ historyStored: 1, skipped: 1, failures: 1 })
		}))

	it('counts a set whose lists are not lists, and takes one with no lists', () =>
		withStore((sql) => {
			expect(run(sql, { 'messaging-history.set': { messages: 5 } as never })).toMatchObject({ failures: 1 })
			expect(run(sql, { 'messaging-history.set': {} as never })).toMatchObject({ failures: 0 })
			expect(run(sql, { 'messaging-history.set': { chats: [], contacts: [], messages: [], isLatest: true } })).toMatchObject({ failures: 0, historyStored: 0 })
		}))
})

const BOB_LID_FOR_TEST = '97531246809753@lid'
