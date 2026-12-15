import { proto } from 'baileys'
import { describe, expect, it } from 'vitest'
import { messageCursor, SECOND_SLOT, waTimestampMs } from '../../src/store/ids'
import { deleteChat, deleteChatMessages, deleteMessages, editMessage, getMessage, getMessageByKey, getMessageRaw, getMessagesByWaIds, insertMessage, listMessages, raiseMessageStatus, revokeMessage, setMessageReactions } from '../../src/store/messages'
import { searchMessages } from '../../src/store/search'
import type { ChatId, EpochMs, MessageId } from '../../src/store/types'
import { getChat } from '../../src/store/chats'
import { aChat, expectIndexMatchesText, ms, prng, rowsOf, text, withStore } from './helpers'

const { Status } = proto.WebMessageInfo
const T = 1_765_584_000_000 // a time in ms; its second starts the id slot 1,765,584,000,000,000

const found = (sql: Parameters<Parameters<typeof withStore>[0]>[0], chatId: ChatId | null, query: string): number[] =>
	searchMessages(sql, { query, chatId, after: null, limit: 200 }).items.map((m) => m.id)

describe('insertMessage', () => {
	it('stores a message under an integer id made from its time', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id, inserted } = insertMessage(sql, text(chat, 'A', T + 250, 'hello world', { fromMe: true, senderJid: null, quotedWaId: 'Q', status: Status.PENDING }))
			expect(inserted).toBe(true)
			expect(id).toBe(1_765_584_000_000_000)
			expect(sql.all('SELECT typeof(id) AS id, typeof(ts) AS ts, typeof(from_me) AS fromMe FROM messages')).toEqual([{ id: 'integer', ts: 'integer', fromMe: 'integer' }])
			expect(getMessage(sql, id)).toEqual({
				id,
				chatId: chat,
				waId: 'A',
				fromMe: true,
				senderJid: null,
				ts: T + 250,
				kind: 'text',
				text: 'hello world',
				quotedWaId: 'Q',
				mediaMime: null,
				mediaSize: null,
				mediaName: null,
				status: Status.PENDING,
				reactions: null,
				editedAt: null,
				revokedAt: null,
				source: 'live',
			})
		}))

	it('keeps media columns, and indexes a caption but not a message without text', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const caption = insertMessage(sql, text(chat, 'P1', T, 'sunset photo', { kind: 'image', mediaMime: 'image/jpeg', mediaSize: 5120, mediaName: 'a.jpg' })).id
			const bare = insertMessage(sql, text(chat, 'P2', T + 1000, null, { mediaMime: 'image/jpeg' })).id
			expect(getMessage(sql, caption)).toMatchObject({ kind: 'image', text: 'sunset photo', mediaMime: 'image/jpeg', mediaSize: 5120, mediaName: 'a.jpg' })
			expect(getMessage(sql, bare)).toMatchObject({ kind: 'image', text: null })
			expect(found(sql, null, 'sunset')).toEqual([caption])
			expect(sql.all('SELECT rowid FROM messages_fts_docsize')).toHaveLength(1)
			expectIndexMatchesText(sql)
		}))

	it('writes nothing for a message stored already, and adds no second FTS5 entry', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const first = insertMessage(sql, text(chat, 'A', T, 'once only'))
			const again = rowsOf(sql, () => insertMessage(sql, text(chat, 'A', T + 5000, 'once only, resent')))
			expect(again.written).toBe(0)
			expect(again.allowance).toBe(0)
			expect(again.value).toEqual({ id: first.id, inserted: false })
			expect(getMessage(sql, first.id)?.text).toBe('once only')
			expect(found(sql, null, 'resent')).toEqual([])
			expect(sql.all('SELECT rowid FROM messages_fts_docsize')).toHaveLength(1)
			expectIndexMatchesText(sql)
		}))

	it('treats the same WhatsApp id in another chat as another message', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			const first = insertMessage(sql, text(a, 'SAME', T, 'one'))
			const second = insertMessage(sql, text(b, 'SAME', T, 'two'))
			expect(second.inserted).toBe(true)
			expect(second.id).not.toBe(first.id)
			expect(getMessageByKey(sql, b, 'SAME')?.text).toBe('two')
		}))

	it('gives messages of one second consecutive ids in the order they came, across chats', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			const ids = [insertMessage(sql, text(a, '1', T, 'x')), insertMessage(sql, text(b, '2', T + 400, 'x')), insertMessage(sql, text(a, '3', T + 999, 'x'))].map((r) => r.id)
			expect(ids).toEqual([1_765_584_000_000_000, 1_765_584_000_000_001, 1_765_584_000_000_002])
		}))

	it('orders ids by message time whatever order the messages are written in, as history arrives newest first', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const times = [T + 30_000, T + 20_000, T + 20_500, T + 10_000, T + 25_000, T]
			const ids = times.map((ts, i) => insertMessage(sql, text(chat, `H${i}`, ts, 'history', { source: 'history' })).id)
			const byId = [...ids].sort((a, b) => a - b).map((id) => getMessage(sql, id)?.ts)
			expect(byId).toEqual([...times].sort((a, b) => a - b))
			expect(ids[1]).toBeLessThan(ids[2] as number) // the same second, in arrival order
		}))

	it('moves to the next second when a second has used up its million ids', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const base = 1_765_584_000 * SECOND_SLOT
			sql.run("INSERT INTO messages (id, chat_id, wa_id, from_me, ts, kind, source) VALUES (?, ?, 'LAST', 0, ?, 'other', 'live')", base + SECOND_SLOT - 1, chat, T)
			const next = insertMessage(sql, text(chat, 'N', T, 'overflow')).id
			expect(next).toBe(base + SECOND_SLOT)
			sql.run("INSERT INTO messages (id, chat_id, wa_id, from_me, ts, kind, source) VALUES (?, ?, 'LAST2', 0, ?, 'other', 'live')", base + 2 * SECOND_SLOT - 1, chat, T)
			expect(insertMessage(sql, text(chat, 'N2', T, 'overflow again')).id).toBe(base + 2 * SECOND_SLOT)
		}))

	it('does not reuse the id of a message that was deleted below the highest in its second', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const ids = ['1', '2', '3'].map((waId) => insertMessage(sql, text(chat, waId, T, 'x')).id)
			deleteMessages(sql, chat, ['1'])
			expect(insertMessage(sql, text(chat, '4', T, 'x')).id).toBe((ids[2] as number) + 1)
		}))

	it('reuses the id of the newest message of a second once it is deleted, for the next message stamped that second', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const [, newest] = ['1', '2'].map((waId) => insertMessage(sql, text(chat, waId, T, 'x')).id)
			deleteMessages(sql, chat, ['2'])
			expect(insertMessage(sql, text(chat, '3', T + 500, 'another message')).id).toBe(newest) // the highest stored in the second, plus one
		}))

	it('orders ids by time only to the second: inside one, by arrival, as WhatsApp timestamps have no fraction', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const later = insertMessage(sql, text(chat, 'L', T + 900, 'history, newest first', { source: 'history' })).id
			const earlier = insertMessage(sql, text(chat, 'E', T + 100, 'history, older', { source: 'history' })).id
			expect(earlier).toBeGreaterThan(later)
			expect(insertMessage(sql, text(chat, 'N', T + 1000, 'next second')).id).toBeGreaterThan(earlier)
		}))

	it('takes a Baileys timestamp in seconds only through waTimestampMs, so an id lands in the message\'s second and not in 1970', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const seconds = proto.WebMessageInfo.fromObject({ messageTimestamp: '1765584000' }).messageTimestamp // a Long, as Baileys decodes it
			const { id } = insertMessage(sql, { chatId: chat, waId: 'W', fromMe: false, ts: waTimestampMs(seconds, T), kind: 'text', text: 'on time', source: 'live' })
			expect(id).toBe(1_765_584_000 * SECOND_SLOT)
			expect(getMessage(sql, id)?.ts).toBe(T)
		}))

	it('stores a timestamp that is not a number as 0, with an id from the first slot', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'NaN', Number.NaN, 'no time'))
			expect(id).toBe(0)
			expect(getMessage(sql, id)?.ts).toBe(0)
		}))

	it('keeps the raw payload apart from the row, and returns exactly the bytes it was given', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const backing = new Uint8Array([9, 9, 1, 2, 3, 4, 9])
			const view = backing.subarray(2, 6) // a view into a larger buffer, as protobuf encoders hand back
			const { id } = insertMessage(sql, text(chat, 'R', T, 'with raw', { raw: view }))
			const other = insertMessage(sql, text(chat, 'N', T + 1000, 'no raw')).id
			expect(Array.from(getMessageRaw(sql, id) ?? [])).toEqual([1, 2, 3, 4])
			expect(getMessageRaw(sql, other)).toBeNull()
			expect(getMessageRaw(sql, 12345 as MessageId)).toBeNull()
			expect(getMessage(sql, id)).not.toHaveProperty('raw')
			expect(listMessages(sql, { chatId: chat, after: null, since: null, limit: 10 }).items[0]).not.toHaveProperty('raw')
		}))
})

describe('a chat\'s messages since a time', () => {
	it('keeps the messages stamped at or after it, its own second split by the stamp, and reads no older row but that second\'s', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const other = aChat(sql, '15550002222@s.whatsapp.net')
			const waIds = (since: number | null, limit = 10) => listMessages(sql, { chatId: chat, after: null, since: since as EpochMs | null, limit }).items.map((m) => m.waId)
			insertMessage(sql, text(chat, 'older', T - 120_000, 'two minutes before'))
			insertMessage(sql, text(chat, 'old', T - 60_000, 'a minute before'))
			insertMessage(sql, text(chat, 'early', T + 200, 'in the second, before the time'))
			insertMessage(sql, text(chat, 'at', T + 500, 'at the time'))
			insertMessage(sql, text(chat, 'late', T + 2_000, 'after it'))
			insertMessage(sql, text(other, 'elsewhere', T + 3_000, 'another chat'))
			expect(waIds(T + 500)).toEqual(['late', 'at'])
			expect(waIds(null)).toEqual(['late', 'at', 'early', 'old', 'older'])
			expect(waIds(T + 10_000)).toEqual([])
			const first = listMessages(sql, { chatId: chat, after: null, since: (T + 500) as EpochMs, limit: 1 })
			expect(listMessages(sql, { chatId: chat, after: messageCursor.decode(first.nextCursor ?? ''), since: (T + 500) as EpochMs, limit: 1 }).items.map((m) => m.waId)).toEqual(['at']) // a page keeps the window
			expect([rowsOf(sql, () => waIds(T + 500)).read, rowsOf(sql, () => waIds(T + 10_000)).read, rowsOf(sql, () => waIds(null)).read]).toEqual([4, 1, 5]) // late, at, early (which `ts` drops) and the one row that ends the range; an empty window reads only that row
		}))
})

describe('lookups', () => {
	it('finds a message by id and by key, and says so when there is none', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', T, 'x'))
			expect(getMessageByKey(sql, chat, 'A')?.id).toBe(id)
			expect(getMessageByKey(sql, chat, 'B')).toBeNull()
			expect(getMessageByKey(sql, (chat + 1) as ChatId, 'A')).toBeNull()
			expect(getMessage(sql, (id + 1) as MessageId)).toBeNull()
		}))
})

describe('editMessage', () => {
	it('replaces the text and the FTS5 entry, and records when', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', T, 'meet at noon'))
			expect(editMessage(sql, chat, 'A', { text: 'meet at three', editedAt: ms(T + 5000) })).toEqual({ id, changed: true })
			expect(getMessage(sql, id)).toMatchObject({ text: 'meet at three', editedAt: ms(T + 5000) })
			expect(found(sql, null, 'noon')).toEqual([])
			expect(found(sql, null, 'three')).toEqual([id])
			expect(found(sql, null, 'meet')).toEqual([id])
			expectIndexMatchesText(sql)
		}))

	it('writes nothing for the same edit again', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', T, 'one'))
			editMessage(sql, chat, 'A', { text: 'two', editedAt: ms(9) })
			const again = rowsOf(sql, () => editMessage(sql, chat, 'A', { text: 'two', editedAt: ms(9) }))
			expect(again.written).toBe(0)
			expect(again.value?.changed).toBe(false)
		}))

	it('updates the edit time alone without touching the index', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', T, 'same'))
			const moved = rowsOf(sql, () => editMessage(sql, chat, 'A', { text: 'same', editedAt: ms(9) }))
			expect(moved.value?.changed).toBe(true)
			expect(moved.written).toBe(1)
			expect(moved.allowance).toBe(0)
		}))

	it('indexes text a message gained and drops the entry of text it lost', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', T, null))
			editMessage(sql, chat, 'A', { text: 'now a caption', editedAt: ms(1) })
			expect(found(sql, null, 'caption')).toEqual([id])
			editMessage(sql, chat, 'A', { text: null, editedAt: ms(2) })
			expect(found(sql, null, 'caption')).toEqual([])
			expectIndexMatchesText(sql)
		}))

	it('says so when the message is not stored', () =>
		withStore((sql) => {
			expect(editMessage(sql, aChat(sql), 'missing', { text: 'x', editedAt: ms(1) })).toBeNull()
		}))

	it('does not bring back a revoked message, whichever of the edit and the revoke arrives first', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const revokedFirst = insertMessage(sql, text(chat, 'A', T, 'plan')).id
			revokeMessage(sql, chat, 'A', ms(T + 9000))
			const late = rowsOf(sql, () => editMessage(sql, chat, 'A', { text: 'plan revised', editedAt: ms(T + 5000) }))
			expect(late.value).toEqual({ id: revokedFirst, changed: false })
			expect(late.written).toBe(0)
			expect(getMessage(sql, revokedFirst)).toMatchObject({ text: null, editedAt: null, revokedAt: T + 9000 })
			const editedFirst = insertMessage(sql, text(chat, 'B', T, 'draft')).id
			editMessage(sql, chat, 'B', { text: 'draft revised', editedAt: ms(T + 5000) })
			revokeMessage(sql, chat, 'B', ms(T + 9000))
			expect(getMessage(sql, editedFirst)).toMatchObject({ text: null, revokedAt: T + 9000 })
			expect(found(sql, null, 'revised')).toEqual([])
			expectIndexMatchesText(sql)
		}))

	it('keeps the newer of two edits, whichever arrives first', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const inOrder = insertMessage(sql, text(chat, 'A', T, 'one')).id
			editMessage(sql, chat, 'A', { text: 'two', editedAt: ms(T + 1000) })
			editMessage(sql, chat, 'A', { text: 'three', editedAt: ms(T + 2000) })
			expect(getMessage(sql, inOrder)).toMatchObject({ text: 'three', editedAt: T + 2000 })
			const reversed = insertMessage(sql, text(chat, 'B', T, 'one')).id
			editMessage(sql, chat, 'B', { text: 'three', editedAt: ms(T + 2000) })
			const older = rowsOf(sql, () => editMessage(sql, chat, 'B', { text: 'two', editedAt: ms(T + 1000) }))
			expect(older.value).toEqual({ id: reversed, changed: false })
			expect(older.written).toBe(0)
			expect(getMessage(sql, reversed)).toMatchObject({ text: 'three', editedAt: T + 2000 })
			expect(found(sql, null, 'two')).toEqual([])
			expectIndexMatchesText(sql)
		}))
})

describe('revokeMessage', () => {
	it('clears the text and the FTS5 entry and keeps the first revoke time', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', T, 'secret plan'))
			insertMessage(sql, text(chat, 'B', T + 1000, 'secret garden'))
			expect(revokeMessage(sql, chat, 'A', ms(777))).toEqual({ id, changed: true })
			expect(getMessage(sql, id)).toMatchObject({ text: null, revokedAt: 777, kind: 'text' })
			expect(found(sql, null, 'secret')).toHaveLength(1)
			expect(found(sql, null, 'plan')).toEqual([])
			const again = rowsOf(sql, () => revokeMessage(sql, chat, 'A', ms(999)))
			expect(again.value).toEqual({ id, changed: false })
			expect(again.written).toBe(0)
			expect(getMessage(sql, id)?.revokedAt).toBe(777)
			expectIndexMatchesText(sql)
		}))

	it('revokes a message that had no text, and says so when the message is not stored', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', T, null))
			expect(revokeMessage(sql, chat, 'A', ms(5))?.changed).toBe(true)
			expect(getMessage(sql, id)?.revokedAt).toBe(5)
			expect(revokeMessage(sql, chat, 'nope', ms(5))).toBeNull()
			expectIndexMatchesText(sql)
		}))
})

describe('raiseMessageStatus and setMessageReactions', () => {
	it('raises a status and never lowers it, saying whose message it is', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const mine = insertMessage(sql, text(chat, 'M', T, 'mine', { fromMe: true, status: Status.PENDING })).id
			const theirs = insertMessage(sql, text(chat, 'T', T + 1000, 'theirs')).id
			expect(raiseMessageStatus(sql, chat, 'M', Status.DELIVERY_ACK)).toEqual({ id: mine, fromMe: true, changed: true })
			const lower = rowsOf(sql, () => raiseMessageStatus(sql, chat, 'M', Status.SERVER_ACK))
			expect(lower.value).toEqual({ id: mine, fromMe: true, changed: false })
			expect(lower.written).toBe(0)
			expect(raiseMessageStatus(sql, chat, 'M', Status.DELIVERY_ACK)?.changed).toBe(false)
			expect(getMessage(sql, mine)?.status).toBe(Status.DELIVERY_ACK)
			expect(raiseMessageStatus(sql, chat, 'T', Status.READ)).toEqual({ id: theirs, fromMe: false, changed: true }) // from a null status
			expect(raiseMessageStatus(sql, chat, 'none', Status.READ)).toBeNull()
		}))

	it('reads a stored status the enum does not have as none, and raises it', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'M', T, 'mine', { fromMe: true }))
			sql.run('UPDATE messages SET status = 99 WHERE id = ?', id)
			expect(getMessage(sql, id)?.status).toBeNull()
			expect(raiseMessageStatus(sql, chat, 'M', Status.SERVER_ACK)?.changed).toBe(true)
			expect(getMessage(sql, id)?.status).toBe(Status.SERVER_ACK)
		}))

	it('replaces the reactions and writes nothing for the same list', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', T, 'x'))
			const at = proto.Reaction.fromObject({ senderTimestampMs: '1765584000123' }).senderTimestampMs // a Long, as Baileys decodes it
			const list: proto.IReaction[] = [
				{ key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'R1' }, text: '👍', senderTimestampMs: at },
				{ key: { remoteJid: 'b@s.whatsapp.net', fromMe: true, id: 'R2' }, text: '❤️', senderTimestampMs: 1_765_584_000_456 },
			]
			expect(setMessageReactions(sql, chat, 'A', list)).toEqual({ id, changed: true })
			expect(getMessage(sql, id)?.reactions).toEqual([
				{ key: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'R1' }, text: '👍', senderTimestampMs: 1_765_584_000_123 },
				{ key: { remoteJid: 'b@s.whatsapp.net', fromMe: true, id: 'R2' }, text: '❤️', senderTimestampMs: 1_765_584_000_456 },
			])
			const again = rowsOf(sql, () => setMessageReactions(sql, chat, 'A', structuredClone(list)))
			expect(again.value?.changed).toBe(false)
			expect(again.written).toBe(0)
			expect(setMessageReactions(sql, chat, 'A', null)?.changed).toBe(true)
			expect(getMessage(sql, id)?.reactions).toBeNull()
			expect(setMessageReactions(sql, chat, 'A', null)?.changed).toBe(false)
			expect(setMessageReactions(sql, chat, 'none', [])).toBeNull()
		}))
})

describe('deleting', () => {
	it('deletes messages by key with their FTS5 entries, in one chat only, past 100 keys', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			const keys = Array.from({ length: 150 }, (_, i) => `K${i}`)
			for (const [i, key] of keys.entries()) insertMessage(sql, text(a, key, T + i * 1000, `bulk delete me ${i}`))
			const other = insertMessage(sql, text(b, 'K0', T, 'bulk delete me too')).id
			insertMessage(sql, text(a, 'KEEP', T + 500_000, 'bulk keep me'))
			expect(deleteMessages(sql, a, [...keys, 'never stored'])).toBe(150)
			expect(found(sql, a, 'bulk')).toHaveLength(1)
			expect(found(sql, null, 'delete')).toEqual([other])
			expect(getMessageByKey(sql, a, 'K0')).toBeNull()
			expect(getMessage(sql, other)).not.toBeNull()
			expectIndexMatchesText(sql)
		}))

	it('deletes nothing for no keys or keys not stored', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', T, 'stay'))
			expect(deleteMessages(sql, chat, [])).toBe(0)
			expect(deleteMessages(sql, chat, ['B'])).toBe(0)
			expect(found(sql, null, 'stay')).toHaveLength(1)
		}))

	it('deletes every message of a chat and its FTS5 entries and leaves the chat row and the other chats', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			for (let i = 0; i < 250; i++) insertMessage(sql, text(a, `M${i}`, T + i * 1000, i % 5 === 0 ? null : `wipe this ${i}`))
			const keep = insertMessage(sql, text(b, 'M0', T, 'wipe not this')).id
			expect(deleteChatMessages(sql, a)).toBe(250)
			expect(listMessages(sql, { chatId: a, after: null, since: null, limit: 10 }).items).toEqual([])
			expect(found(sql, null, 'wipe')).toEqual([keep])
			expect(sql.all('SELECT id FROM chats')).toHaveLength(2)
			expect(deleteChatMessages(sql, a)).toBe(0)
			expectIndexMatchesText(sql)
		}))
})

describe('deleteChat', () => {
	it('deletes the chat row, its messages and their index entries, and leaves the other chats', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			for (let i = 0; i < 30; i++) insertMessage(sql, text(a, `M${i}`, T + i * 1000, i % 3 === 0 ? null : `gone ${i}`))
			const keep = insertMessage(sql, text(b, 'M0', T, 'gone but kept')).id
			const removed = rowsOf(sql, () => deleteChat(sql, a))
			expect(removed.value).toEqual({ chat: true, messages: 30 })
			expect(removed.written).toBe(30 + 20 + 1) // a delete counts one row per row deleted, its index entries not: 30 messages, 20 FTS5 entries, the chat
			expect(getChat(sql, a)).toBeNull()
			expect(found(sql, null, 'gone')).toEqual([keep])
			expect(getChat(sql, b)).not.toBeNull()
			expectIndexMatchesText(sql)
			expect(rowsOf(sql, () => deleteChat(sql, a))).toMatchObject({ value: { chat: false, messages: 0 }, written: 0 })
		}))
})

describe('a random history of writes', () => {
	it('keeps the index equal to the text and FTS5\'s own integrity check passing', () =>
		withStore((sql) => {
			const rand = prng(42)
			const pick = <V>(values: readonly V[]): V => values[Math.floor(rand() * values.length)] as V
			const chats = [aChat(sql), aChat(sql, '15550002222@s.whatsapp.net'), aChat(sql, '15550003333@s.whatsapp.net')]
			const words = ['alpha', 'beta', 'Gamma', 'délta', 'eps']
			const body = () => (rand() < 0.15 ? null : Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(words)).join(' '))
			let clock = T
			for (let step = 0; step < 600; step++) {
				clock += 250
				const chat = pick(chats)
				const waId = `W${Math.floor(rand() * 40)}`
				const roll = rand()
				if (roll < 0.35) insertMessage(sql, text(chat, waId, clock, body()))
				else if (roll < 0.55) editMessage(sql, chat, waId, { text: body(), editedAt: ms(clock - Math.floor(rand() * 4000)) }) // some arrive late
				else if (roll < 0.62) {
					const current = getMessageByKey(sql, chat, waId)
					if (current) editMessage(sql, chat, waId, { text: current.text, editedAt: ms(clock) }) // an edit to the same text
				} else if (roll < 0.72) revokeMessage(sql, chat, waId, ms(clock))
				else if (roll < 0.82) deleteMessages(sql, chat, [waId, `W${Math.floor(rand() * 40)}`])
				else if (roll < 0.85) deleteChatMessages(sql, chat)
				else if (roll < 0.87) deleteChat(sql, chat) // its id stays in the list, as a stale caller would hold it
				else insertMessage(sql, text(chat, waId, clock, body())) // a repeat when the key is stored
				if (step % 100 === 99) expectIndexMatchesText(sql)
			}
			expect(sql.all<{ n: number }>('SELECT count(*) AS n FROM messages')[0]?.n).toBeGreaterThan(20)
			expectIndexMatchesText(sql)
		}))
})

describe('listMessages', () => {
	const walk = (sql: Parameters<Parameters<typeof withStore>[0]>[0], chatId: ChatId, limit: number) => {
		const pages: number[][] = []
		let after: MessageId | null = null
		do {
			const page = listMessages(sql, { chatId, after, since: null, limit })
			pages.push(page.items.map((m) => m.id))
			after = page.nextCursor === null ? null : messageCursor.decode(page.nextCursor)
			expect(page.nextCursor === null || after !== null).toBe(true)
		} while (after !== null)
		return pages
	}

	it('lists a chat newest first and every message once across pages, with more messages than a page', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			const ids = Array.from({ length: 120 }, (_, i) => insertMessage(sql, text(a, `M${i}`, T + i * 1000, `m${i}`)).id)
			for (let i = 0; i < 30; i++) insertMessage(sql, text(b, `M${i}`, T + i * 1000 + 500, 'other chat'))
			const pages = walk(sql, a, 50)
			expect(pages.map((p) => p.length)).toEqual([50, 50, 20])
			expect(pages.flat()).toEqual([...ids].reverse())
		}))

	it('ends on an exact multiple of the page size without an empty page, and has no page for an empty chat', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			expect(listMessages(sql, { chatId: chat, after: null, since: null, limit: 50 })).toEqual({ items: [], nextCursor: null })
			for (let i = 0; i < 100; i++) insertMessage(sql, text(chat, `M${i}`, T + i * 1000, 'x'))
			expect(walk(sql, chat, 50).map((p) => p.length)).toEqual([50, 50])
		}))

	it('lists messages of the same second in id order', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const ids = Array.from({ length: 5 }, (_, i) => insertMessage(sql, text(chat, `S${i}`, T, 'same second')).id)
			expect(walk(sql, chat, 2).flat()).toEqual([...ids].reverse())
		}))
})

describe('getMessagesByWaIds', () => {
	it('returns the messages of one chat with the ids given, and not those of another chat or an id nothing has', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const other = aChat(sql, '15550002222@s.whatsapp.net')
			insertMessage(sql, text(chat, 'A', 1000, 'one'))
			insertMessage(sql, text(chat, 'B', 2000, 'two'))
			insertMessage(sql, text(other, 'A', 3000, 'elsewhere'))
			expect(
				getMessagesByWaIds(sql, chat, ['A', 'B', 'MISSING'])
					.map((row) => row.text)
					.sort((x, y) => String(x).localeCompare(String(y))),
			).toEqual(['one', 'two'])
			expect(getMessagesByWaIds(sql, chat, [])).toEqual([])
		}))
})
