import { proto } from 'baileys'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../../src/db/sql'
import { ingest } from '../../src/ingest/ingest'
import { findChat } from '../../src/store/chats'
import { getMessageByKey } from '../../src/store/messages'
import { ANN, ANN_LID, BOB, BOB_LID, chat, contact, edit, GROUP, keyOf, message, OPTIONS, reaction, revoke, run, Status, T0, update, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

afterEach(() => {
	vi.restoreAllMocks()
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
		'contacts.upsert': [contact({ id: ANN_LID, phoneNumber: ANN, name: 'Ann', notify: 'Ann P' })],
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
