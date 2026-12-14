import { proto } from 'baileys'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../../src/db/sql'
import { ingest } from '../../src/ingest/ingest'
import { findChat } from '../../src/store/chats'
import { getMessageByKey } from '../../src/store/messages'
import { ANN, ANN_LID, BOB, BOB_LID, chat, edit, GROUP, keyOf, message, OPTIONS, reaction, revoke, run, Status, T0, update, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

describe('a malformed LID mapping row', () => {
	it('is no mapping: the message is stored under its own JID, and nothing fails', () =>
		withStore((sql) => {
			sql.run("INSERT INTO signal_keys (type, id, value) VALUES ('lid-mapping', ?, '{not json')", ANN.replace(/@.*/, ''))
			const result = run(sql, { 'messages.upsert': { type: 'notify' as const, messages: [message({ id: 'M', text: 'hello' })] } })
			expect(result).toMatchObject({ failures: 0, messagesStored: 1 })
			expect(findChat(sql, [ANN])?.row.altJid).toBeNull()
		}))
})

describe('a map with a broken event in the middle', () => {
	it('stores everything around it and counts the broken one', () =>
		withStore((sql) => {
			const events = {
				'messages.upsert': { type: 'notify' as const, messages: [message({ id: 'BEFORE', text: 'before' }), { key: null } as never, message({ id: 'AFTER', at: 1, text: 'after' })] },
				'messages.update': [update({ id: 'X' }, { status: Status.READ }), edit('BEFORE', 'edited', 5)],
				'messages.reaction': [{ key: { remoteJid: ANN } as never, reaction: { text: '👍' } }, reaction(keyOf('AFTER'), '🎉', 6)],
				'contacts.update': [{ id: ANN, notify: 'Ann' }, null as never, { id: BOB, notify: 'Bob' }],
				'chats.update': [{ id: ANN, name: 'Ann' }, { name: 'no id' } as never],
				'chats.upsert': [chat({ id: BOB, name: 'Bob' })],
				'groups.update': [{ subject: 'no id' } as never],
				'messages.delete': { keys: [{ remoteJid: ANN } as never] },
				'message-receipt.update': [{ key: { remoteJid: ANN } as never, receipt: {} }],
			}
			const result = run(sql, events)
			expect(result.failures).toBe(8)
			expect(result.firstFailure).toBeTypeOf('string')
			expect(result).toMatchObject({ messagesStored: 2 })
			const chatId = findChat(sql, [ANN])!.row.id
			expect(getMessageByKey(sql, chatId, 'BEFORE')?.text).toBe('edited')
			expect(getMessageByKey(sql, chatId, 'AFTER')?.reactions?.map((r) => r.text)).toEqual(['🎉'])
			expect(findChat(sql, [ANN])?.row.name).toBe('Ann')
			expect(findChat(sql, [BOB])?.row.name).toBe('Bob')
			expect(sql.all('SELECT push_name AS p FROM contacts ORDER BY id')).toEqual([{ p: 'Ann' }, { p: 'Bob' }])
		}))

	it('rolls back what a failing item wrote before it failed', () =>
		withStore((sql) => {
			const encode = proto.WebMessageInfo.encode.bind(proto.WebMessageInfo)
			vi.spyOn(proto.WebMessageInfo, 'encode').mockImplementation((info) => {
				if (info.key?.id === 'BAD') throw new RangeError('cannot encode')
				return encode(info)
			})
			const result = run(sql, upsert(message({ id: 'GOOD', text: 'good' }), message({ id: 'BAD', chat: BOB, at: 1, text: 'bad' })))
			expect(result).toMatchObject({ messagesStored: 1, failures: 1, firstFailure: 'cannot encode' })
			expect(findChat(sql, [BOB])).toBeNull() // the chat that BAD created is rolled back with it
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 1 }])
		}))

	it('lets nothing of a failed item reach the next: not its counters, its chat update or its unread count, though SQLite reuses the chat id it rolled back', () =>
		withStore((sql) => {
			const bad = (id: string, at: number) => Object.assign(message({ id, chat: ANN, at, text: 'fails after its row is written' }), { reactions: [{ text: '👍', key: 5 }] }) // a reaction proto refuses
			const result = run(sql, upsert(bad('BAD', 50), message({ id: 'GOOD', chat: CAROL, at: 1, text: 'good' })))
			expect(result).toMatchObject({ messagesStored: 1, newestMessageAt: (T0 + 1) * 1000, failures: 1 })
			expect(findChat(sql, [ANN])).toBeNull()
			expect(findChat(sql, [CAROL])?.row).toMatchObject({ id: 1, unreadCount: 1, lastMessageAt: (T0 + 1) * 1000 }) // the id BAD's chat had
			const history = run(sql, { 'messaging-history.set': { chats: [], contacts: [], messages: [bad('HBAD', 60), message({ id: 'H1', at: 10, text: 'one' }), message({ id: 'H2', at: 5, text: 'two' })], isLatest: true } }, { history: { messages: 2, rows: Number.POSITIVE_INFINITY } })
			expect(history).toMatchObject({ messagesStored: 2, historyStored: 2, historySkipped: 0, historyStopped: null, failures: 1 })
		}))

	it('counts a hostile map as failures and returns a result: a getter that throws, a list that is not one, a JID that is not a string', () =>
		withStore((sql) => {
			const hostile = new Proxy({ 'contacts.upsert': [{ id: ANN, name: 'Ann' }] }, {
				get: (target, name, receiver) => {
					if (name === 'messages.upsert') throw new Error('a getter that throws')
					return Reflect.get(target, name, receiver)
				},
			})
			expect(run(sql, hostile as never)).toMatchObject({ failures: 1, firstFailure: 'a getter that throws' })
			expect(sql.all('SELECT saved_name AS n FROM contacts')).toEqual([{ n: 'Ann' }])
			const numbered = message({ id: 'X', text: 'a chat JID that is a number' })
			Object.assign(numbered.key, { remoteJid: 5 })
			expect(run(sql, { 'chats.delete': 5, 'messages.upsert': { type: 'notify', messages: [numbered] } } as never)).toMatchObject({ failures: 2, messagesStored: 0 })
		}))

	it('returns a result when the options cannot be read, or the transaction itself throws', () =>
		withStore((sql) => {
			expect(ingest(sql, upsert(message({ id: 'A', text: 'x' })), { ...OPTIONS, me: 5 as never })).toMatchObject({ failures: 1, messagesStored: 0, rowsWritten: 0, firstFailure: expect.any(String) })
			vi.spyOn(sql, 'transaction').mockImplementation(() => {
				throw new Error('the storage is gone')
			})
			expect(ingest(sql, upsert(message({ id: 'A', text: 'x' })), OPTIONS)).toMatchObject({ failures: 1, messagesStored: 0, firstFailure: 'the storage is gone' })
		}))

	it('counts an event that is not what its name says, and goes on', () =>
		withStore((sql) => {
			const events = { 'messages.update': { not: 'a list' }, 'chats.upsert': 7, 'messages.delete': null, 'contacts.upsert': [{ id: ANN, name: 'Ann' }] } as never
			const result = run(sql, events)
			expect(result.failures).toBe(2) // an object and a number are not lists
			expect(sql.all('SELECT saved_name AS n FROM contacts')).toEqual([{ n: 'Ann' }])
		}))
})

describe('events that are not stored, or not events', () => {
	it('ignores presence, calls, labels, the blocklist, newsletters and connection events, writing nothing', () =>
		withStore((sql) => {
			const result = run(sql, {
				'presence.update': { id: ANN, presences: {} },
				call: [],
				'labels.edit': { id: '1', name: 'x', color: 1, deleted: false, predefinedId: undefined },
				'blocklist.set': { blocklist: [ANN] },
				'newsletter.view': { id: 'n', server_id: '1', count: 3 },
				'connection.update': { connection: 'open' },
				'creds.update': {},
				'messaging-history.status': { syncType: proto.HistorySync.HistorySyncType.RECENT, status: 'complete', explicit: true },
			})
			expect(result).toMatchObject({ events: 0, rowsWritten: 0, failures: 0 })
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 0 }])
		}))

	it('takes an empty map, a map that is null and one that is not an object', () =>
		withStore((sql) => {
			for (const events of [{}, null, 'text', 7]) expect(ingest(sql, events as never, OPTIONS)).toMatchObject({ events: 0, failures: 0, rowsWritten: 0 })
		}))
})

const dump = (sql: Sql) =>
	JSON.stringify(
		['chats', 'messages', 'contacts'].map((table) => sql.all(`SELECT * FROM ${table} ORDER BY id`).map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== 'raw')))),
	)

describe('the same map written twice', () => {
	const events = {
		'lid-mapping.update': { lid: BOB_LID, pn: BOB },
		'contacts.upsert': [{ id: ANN_LID, phoneNumber: ANN, name: 'Ann', notify: 'Ann P' }],
		'contacts.update': [{ id: BOB, notify: 'Bob' }],
		'chats.upsert': [chat({ id: BOB, name: 'Bob', unreadCount: 2, archived: true, pinned: 3, muteEndTime: 5 })],
		'groups.upsert': [{ id: GROUP, subject: 'Family', owner: ANN, participants: [{ id: ANN, admin: 'admin' as const }, { id: BOB }] }],
		'messages.upsert': {
			type: 'notify' as const,
			messages: [
				message({ id: 'A', chat: ANN, alt: ANN_LID, text: 'first message' }),
				message({ id: 'B', chat: ANN, at: 1, text: 'will be edited' }),
				message({ id: 'C', chat: ANN, at: 2, text: 'will be revoked' }),
				message({ id: 'D', chat: ANN, at: 3, fromMe: true, text: 'sent by me', status: Status.SERVER_ACK }),
				message({ id: 'E', chat: GROUP, participant: BOB, at: 4, text: 'group message from Bob' }),
				message({ id: 'F', chat: ANN, at: 5, message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 10, caption: 'a photo with a caption' } } }),
				message({ id: 'G', chat: BOB_LID, at: 6, text: 'by LID', extra: { reactions: [{ key: keyOf('R', BOB_LID), text: '👍', senderTimestampMs: T0 * 1000 }] } }),
			],
		},
		'messages.update': [edit('B', 'was edited', 10), revoke('C'), update(keyOf('D', ANN, true), { status: Status.READ }), update(keyOf('A'), { status: Status.READ })],
		'messages.reaction': [reaction(keyOf('A'), '🎉', 12, keyOf('R1', ANN, false, { participant: ANN })), reaction(keyOf('A'), '👍', 13, keyOf('R2', ANN, false, { participant: BOB }))],
		'message-receipt.update': [{ key: keyOf('E', GROUP), receipt: { userJid: ME_JID, readTimestamp: T0 + 20 } }],
		'messages.delete': { keys: [keyOf('NOT-STORED')] },
		'groups.update': [{ id: GROUP, subject: 'Family 2' }],
		'group-participants.update': { id: GROUP, author: ANN, participants: [{ id: '15550004444@s.whatsapp.net' }], action: 'add' as const },
		'chats.update': [{ id: ANN, unreadCount: 1, conversationTimestamp: T0 + 6 }, { id: BOB, unreadCount: -1 }],
		'chats.delete': ['15550007777@s.whatsapp.net'],
	}

	it('leaves the same rows and writes no rows and stores no message the second time', () =>
		withStore((sql) => {
			const first = run(sql, events)
			expect(first).toMatchObject({ failures: 0, messagesStored: 7 })
			expect(first.rowsWritten).toBeGreaterThan(40)
			const after = dump(sql)
			const second = run(sql, events)
			expect(second).toMatchObject({ failures: 0, messagesStored: 0, rowsWritten: 0 })
			expect(dump(sql)).toBe(after)
		}))
})

const ME_JID = '15559990000@s.whatsapp.net'
const CAROL = '15550003333@s.whatsapp.net'
