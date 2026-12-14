import { describe, expect, it } from 'vitest'
import { findChat } from '../../src/store/chats'
import { getMessageByKey } from '../../src/store/messages'
import { searchMessages } from '../../src/store/search'
import type { Sql } from '../../src/db/sql'
import { ANN, ANN_LID, BOB, edit, GROUP, keyOf, ME, ME_LID, message, reaction, revoke, run, Status, T0, update, upsert } from '../fixtures/events'
import type { StatusValue } from '../fixtures/events'
import { expectIndexMatchesText, withStore } from '../store/helpers'

const stored = (sql: Sql, id: string, jid = ANN) => getMessageByKey(sql, findChat(sql, [jid])!.row.id, id)
const found = (sql: Sql, query: string) => searchMessages(sql, { query, chatId: null, after: null, limit: 50 }).items.map((m) => m.waId)

describe('an edit', () => {
	it('replaces the text and its index entry, and records when', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'original words' })))
			const result = run(sql, { 'messages.update': [edit('M', 'edited words', 30)] })
			expect(result).toMatchObject({ unmatchedUpdates: 0, failures: 0 })
			expect(stored(sql, 'M')).toMatchObject({ text: 'edited words', editedAt: (T0 + 30) * 1000 })
			expect(found(sql, 'original')).toEqual([])
			expect(found(sql, 'edited')).toEqual(['M'])
			expectIndexMatchesText(sql)
		}))

	it('is written after its message when both are in one map, whatever the order Baileys gave', () =>
		withStore((sql) => {
			const result = run(sql, { 'messages.update': [edit('M', 'edited words', 30)], ...upsert(message({ id: 'M', text: 'original words' })) })
			expect(result.unmatchedUpdates).toBe(0)
			expect(stored(sql, 'M')?.text).toBe('edited words')
			expectIndexMatchesText(sql)
		}))

	it('names its target by the other form of the chat JID, and a miss is counted and writes nothing', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', alt: ANN_LID, text: 'original words' })))
			run(sql, { 'messages.update': [edit('M', 'by LID', 30, ANN_LID)] })
			expect(stored(sql, 'M')?.text).toBe('by LID')
			const before = sql.counts.written
			const miss = run(sql, { 'messages.update': [edit('NEVER', 'nothing', 31), edit('M', 'unknown chat', 32, BOB)] })
			expect(miss).toMatchObject({ unmatchedUpdates: 2, rowsWritten: 0 })
			expect(sql.counts.written).toBe(before)
		}))

	it('that arrives in a map before its message is counted as unmatched, and the message later keeps its original text', () =>
		withStore((sql) => {
			expect(run(sql, { 'messages.update': [edit('M', 'edited words', 30)] }).unmatchedUpdates).toBe(1) // no chat yet
			run(sql, upsert(message({ id: 'OTHER', text: 'opens the chat' })))
			expect(run(sql, { 'messages.update': [edit('M', 'edited words', 30)] }).unmatchedUpdates).toBe(1) // a chat, and no message
			run(sql, upsert(message({ id: 'M', at: 1, text: 'original words' })))
			expect(stored(sql, 'M')).toMatchObject({ text: 'original words', editedAt: null })
		}))

	it('is not applied to a revoked message, nor an older edit over a newer one', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'original words' }), message({ id: 'R', at: 1, text: 'to be revoked' })))
			run(sql, { 'messages.update': [edit('M', 'second edit', 40), edit('M', 'first edit', 20), revoke('R'), edit('R', 'too late', 50)] })
			expect(stored(sql, 'M')?.text).toBe('second edit')
			expect(stored(sql, 'R')).toMatchObject({ text: null, revokedAt: expect.any(Number) })
			expectIndexMatchesText(sql)
		}))
})

describe('a revoke', () => {
	it('clears the text and its index entry and stamps the receive time', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'secret words' })))
			run(sql, { 'messages.update': [revoke('M')] })
			expect(stored(sql, 'M')).toMatchObject({ text: null, revokedAt: 1_765_584_100_000 })
			expect(found(sql, 'secret')).toEqual([])
			expectIndexMatchesText(sql)
		}))

	it('in one map with its message leaves the message revoked and unindexed, in either order', () =>
		withStore((sql) => {
			run(sql, { 'messages.update': [revoke('M')], ...upsert(message({ id: 'M', text: 'secret words' })) })
			expect(stored(sql, 'M')).toMatchObject({ text: null, revokedAt: expect.any(Number) })
			expectIndexMatchesText(sql)
		}))

	it('that comes before its message across maps is counted, and the message is stored whole', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'OPEN', text: 'opens the chat' })))
			expect(run(sql, { 'messages.update': [revoke('M')] }).unmatchedUpdates).toBe(1)
			run(sql, upsert(message({ id: 'M', at: 1, text: 'secret words' })))
			expect(stored(sql, 'M')).toMatchObject({ text: 'secret words', revokedAt: null })
		}))

	it('is skipped when a status or a revoke of a message names no change at all', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'x' })))
			expect(run(sql, { 'messages.update': [update(keyOf('M'), { starred: true })] }).skipped).toBe(1)
		}))
})

describe('a status', () => {
	it('only rises on a message we sent', () =>
		withStore((sql) => {
			run(sql, { 'messages.upsert': { type: 'append', messages: [message({ id: 'S', fromMe: true, text: 'sent', status: Status.PENDING })] } })
			const rise = (status: StatusValue) => run(sql, { 'messages.update': [update(keyOf('S', ANN, true), { status })] })
			rise(Status.DELIVERY_ACK)
			rise(Status.SERVER_ACK)
			expect(stored(sql, 'S')?.status).toBe(Status.DELIVERY_ACK)
			expect(rise(Status.DELIVERY_ACK).rowsWritten).toBe(0)
			rise(Status.READ)
			expect(stored(sql, 'S')?.status).toBe(Status.READ)
		}))

	it('is not kept for a message that is not ours unless it is READ, and a READ lowers the unread count once', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', text: 'one' }), message({ id: 'B', at: 1, text: 'two' })))
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(2)
			const status = (id: string, value: StatusValue, fromMe = false) => run(sql, { 'messages.update': [update(keyOf(id, ANN, fromMe), { status: value })] })
			expect(status('A', Status.DELIVERY_ACK).skipped).toBe(1)
			expect(stored(sql, 'A')?.status).toBeNull()
			status('A', Status.READ, true) // the key's fromMe is unreliable: the stored row decides
			expect(stored(sql, 'A')?.status).toBe(Status.READ)
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(1)
			expect(status('A', Status.READ).rowsWritten).toBe(0) // a repeat lowers nothing
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(1)
		}))

	it('floors the unread count at 0, and counts a status for a message not stored', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', text: 'one', status: undefined })))
			run(sql, { 'chats.update': [{ id: ANN, unreadCount: 0 }] })
			const read = run(sql, { 'messages.update': [update(keyOf('A'), { status: Status.READ }), update(keyOf('GONE'), { status: Status.READ })] })
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(0)
			expect(read.unmatchedUpdates).toBe(1)
		}))

	it('is applied in the same map as the message that it is read in', () =>
		withStore((sql) => {
			run(sql, { ...upsert(message({ id: 'A', text: 'one' })), 'messages.update': [update(keyOf('A'), { status: Status.READ })] })
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(0)
		}))
})

describe('a receipt', () => {
	const receipt = (id: string, userJid: string, times: { receiptTimestamp?: number; readTimestamp?: number }, chat = GROUP) => ({ 'message-receipt.update': [{ key: keyOf(id, chat, true), receipt: { userJid, ...times } }] })

	it('advances a group message we sent when its first member receives it and reads it', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'S', chat: GROUP, fromMe: true, text: 'to the group', status: Status.SERVER_ACK })))
			run(sql, receipt('S', BOB, { receiptTimestamp: T0 + 2 }))
			expect(stored(sql, 'S', GROUP)?.status).toBe(Status.DELIVERY_ACK)
			run(sql, receipt('S', ANN, { receiptTimestamp: T0 + 3, readTimestamp: T0 + 4 }))
			expect(stored(sql, 'S', GROUP)?.status).toBe(Status.READ)
			expect(run(sql, receipt('S', BOB, { readTimestamp: T0 + 9 })).rowsWritten).toBe(0)
		}))

	it('says nothing when it has no time, or when our own device reads our own message', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'S', chat: GROUP, fromMe: true, text: 'to the group' })))
			expect(run(sql, receipt('S', BOB, {})).skipped).toBe(1)
			expect(run(sql, receipt('S', ME, { readTimestamp: T0 + 4 })).skipped).toBe(1)
			expect(stored(sql, 'S', GROUP)?.status).toBeNull()
		}))

	it('lowers the unread count once when our own device reads a message of someone else, and ignores a member reading it', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'G', chat: GROUP, participant: BOB, text: 'hello group' }), message({ id: 'H', chat: GROUP, participant: BOB, at: 1, text: 'hello again' })))
			expect(findChat(sql, [GROUP])?.row.unreadCount).toBe(2)
			const read = (userJid: string) => run(sql, { 'message-receipt.update': [{ key: keyOf('G', GROUP), receipt: { userJid, readTimestamp: T0 + 9 } }] })
			expect(read(ANN).skipped).toBe(1) // a member's read of a message that is not ours
			expect(read(`${ME.split('@')[0]}:3@s.whatsapp.net`).rowsWritten).toBeGreaterThan(0) // our own device, with a device suffix
			expect(read(ME_LID).rowsWritten).toBe(0)
			expect(findChat(sql, [GROUP])?.row.unreadCount).toBe(1)
			expect(stored(sql, 'G', GROUP)?.status).toBe(Status.READ)
		}))

	it('takes a play by our own device as a read of someone else\'s voice note', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'V', chat: GROUP, participant: BOB, message: { audioMessage: { ptt: true } } })))
			run(sql, { 'message-receipt.update': [{ key: keyOf('V', GROUP), receipt: { userJid: ME, playedTimestamp: T0 + 9 } }] })
			expect(stored(sql, 'V', GROUP)?.status).toBe(Status.READ)
			expect(findChat(sql, [GROUP])?.row.unreadCount).toBe(0)
		}))

	it('counts a receipt for a message that is not stored', () =>
		withStore((sql) => {
			expect(run(sql, receipt('NOPE', BOB, { receiptTimestamp: T0 })).unmatchedUpdates).toBe(1)
			run(sql, upsert(message({ id: 'S', chat: GROUP, fromMe: true, text: 'x' })))
			expect(run(sql, receipt('NOPE', BOB, { receiptTimestamp: T0 })).unmatchedUpdates).toBe(1)
		}))
})

describe('a reaction', () => {
	it('is stored on its target, replaced by the same person, and removed by an empty one', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'react to me' })))
			const target = keyOf('M')
			const by = (id: string, participant: string) => keyOf(id, ANN, false, { participant })
			run(sql, { 'messages.reaction': [reaction(target, '👍', 5, by('R1', ANN)), reaction(target, '🎉', 6, by('R2', BOB))] })
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['👍', '🎉'])
			run(sql, { 'messages.reaction': [reaction(target, '❤️', 9, by('R3', ANN))] })
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['🎉', '❤️'])
			run(sql, { 'messages.reaction': [reaction(target, '', 11, by('R4', ANN))] })
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['🎉'])
			run(sql, { 'messages.reaction': [reaction(target, '', 12, by('R5', BOB))] })
			expect(stored(sql, 'M')?.reactions).toBeNull()
		}))

	it('does not let an older reaction replace a newer one from the same person, as history delivers them out of order', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'react to me' })))
			const by = keyOf('R', ANN, false, { participant: ANN })
			run(sql, { 'messages.reaction': [reaction(keyOf('M'), '❤️', 9, by), reaction(keyOf('M'), '👍', 5, by)] })
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['❤️'])
		}))

	it('writes no rows the second time, in any order, and counts a reaction naming a message that is not stored', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', alt: ANN_LID, text: 'react to me' })))
			const map = { 'messages.reaction': [reaction(keyOf('M', ANN_LID), '👍', 5, keyOf('R1', ANN, false, { participant: ANN })), reaction(keyOf('M', ANN_LID), '🎉', 6, keyOf('R2', ANN, false, { participant: BOB })), reaction(keyOf('GONE'), '👍', 7)] }
			expect(run(sql, map)).toMatchObject({ unmatchedUpdates: 1 }) // the target named by the LID was found; the other is not stored
			expect(run(sql, map).rowsWritten).toBe(0)
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['👍', '🎉'])
		}))
})

describe('a delete', () => {
	it('removes the messages and their index entries by key, and counts a key in an unknown chat', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', text: 'delete me' }), message({ id: 'B', at: 1, text: 'keep me' }), message({ id: 'C', at: 2, text: 'and me too' })))
			const result = run(sql, { 'messages.delete': { keys: [keyOf('A'), keyOf('NEVER'), keyOf('X', BOB)] } })
			expect(result).toMatchObject({ unmatchedUpdates: 1, failures: 0 })
			expect(stored(sql, 'A')).toBeNull()
			expect(found(sql, 'keep')).toEqual(['B'])
			expectIndexMatchesText(sql)
		}))

	it('removes every message of a chat for { jid, all }, leaving the chat', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', alt: ANN_LID, text: 'one' }), message({ id: 'B', at: 1, text: 'two' })))
			run(sql, upsert(message({ id: 'Z', chat: BOB, text: 'other chat' })))
			expect(run(sql, { 'messages.delete': { jid: ANN_LID, all: true } }).unmatchedUpdates).toBe(0)
			expect(sql.all('SELECT count(*) AS n FROM messages')).toEqual([{ n: 1 }])
			expect(findChat(sql, [ANN])).not.toBeNull()
			expect(run(sql, { 'messages.delete': { jid: '15550007777@s.whatsapp.net', all: true } }).unmatchedUpdates).toBe(1)
			expectIndexMatchesText(sql)
		}))

	it('removes a chat with its messages for chats.delete, and writes nothing for one already gone, nor for the update a message of the same map left pending', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', text: 'one' }), message({ id: 'Z', chat: BOB, text: 'other' })))
			const result = run(sql, { ...upsert(message({ id: 'B', at: 1, text: 'two' })), 'chats.delete': [ANN, '15550007777@s.whatsapp.net'] }) // B opens a pending update for a chat deleted in the same map
			expect(result).toMatchObject({ failures: 0, skipped: 1 })
			expect(findChat(sql, [ANN])).toBeNull()
			expect(sql.all('SELECT count(*) AS n FROM messages')).toEqual([{ n: 1 }])
			expectIndexMatchesText(sql)
		}))
})
