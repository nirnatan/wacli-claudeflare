import { proto } from 'baileys'
import { describe, expect, it } from 'vitest'
import { findChat, getChat } from '../../src/store/chats'
import { getMessageByKey, getMessageRaw } from '../../src/store/messages'
import type { Sql } from '../../src/db/sql'
import { ANN, ANN_LID, BOB, GROUP, ME, ME_LID, message, RECEIVED, run, Status, storeMappings, StubType, T0, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

const stored = (sql: Sql, id: string, jid = ANN) => {
	const chat = findChat(sql, [jid])
	return chat ? getMessageByKey(sql, chat.row.id, id) : null
}

const bytes = (n: number) => new Uint8Array(n).fill(7)
const media = { mediaKey: bytes(32), fileSha256: bytes(32), jpegThumbnail: bytes(300), mimetype: 'image/jpeg', fileLength: 48_000 }

describe('the kind, text and media of each message', () => {
	const cases: [string, proto.IMessage, Record<string, unknown>][] = [
		['a plain text', { conversation: 'hello there' }, { kind: 'text', text: 'hello there' }],
		['a text with a quoted message', { extendedTextMessage: { text: 'replying to you', contextInfo: { stanzaId: 'ORIGINAL', participant: ANN } } }, { kind: 'text', text: 'replying to you', quotedWaId: 'ORIGINAL' }],
		['a photo with a caption', { imageMessage: { ...media, caption: 'sunset' } }, { kind: 'image', text: 'sunset', mediaMime: 'image/jpeg', mediaSize: 48_000 }],
		['a photo without one', { imageMessage: media }, { kind: 'image', text: null, mediaMime: 'image/jpeg' }],
		['a video', { videoMessage: { ...media, mimetype: 'video/mp4', caption: 'clip', fileLength: 2_000_000 } }, { kind: 'video', text: 'clip', mediaMime: 'video/mp4', mediaSize: 2_000_000 }],
		['a voice note', { audioMessage: { ...media, mimetype: 'audio/ogg; codecs=opus', ptt: true } }, { kind: 'audio', text: null, mediaMime: 'audio/ogg; codecs=opus' }],
		['a document', { documentMessage: { ...media, mimetype: 'application/pdf', fileName: 'invoice.pdf', caption: 'the invoice' } }, { kind: 'document', text: 'the invoice', mediaName: 'invoice.pdf' }],
		['a document with a title only', { documentMessage: { ...media, mimetype: 'application/pdf', title: 'Plan' } }, { kind: 'document', mediaName: 'Plan' }],
		['a sticker', { stickerMessage: { ...media, mimetype: 'image/webp' } }, { kind: 'sticker', text: null, mediaMime: 'image/webp' }],
		['a location', { locationMessage: { degreesLatitude: 32.1, degreesLongitude: 34.8, name: 'Cafe' } }, { kind: 'location', text: null, mediaMime: null }],
		['a live location', { liveLocationMessage: { degreesLatitude: 32.1, degreesLongitude: 34.8 } }, { kind: 'location' }],
		['a contact card', { contactMessage: { displayName: 'Ann', vcard: 'BEGIN:VCARD' } }, { kind: 'contact', text: null }],
		['several contact cards', { contactsArrayMessage: { displayName: 'Two', contacts: [] } }, { kind: 'contact' }],
		['a poll', { pollCreationMessageV3: { name: 'Lunch?', options: [{ optionName: 'yes' }] } }, { kind: 'poll', text: null }],
		['a message of a kind the store has no column for', { albumMessage: { expectedImageCount: 3 } }, { kind: 'other', text: null }],
		['an image inside a view-once wrapper', { viewOnceMessage: { message: { imageMessage: { ...media, caption: 'once' } } } }, { kind: 'image', text: 'once' }],
		['a document inside an ephemeral wrapper', { ephemeralMessage: { message: { conversation: 'it disappears' } } }, { kind: 'text', text: 'it disappears' }],
		['an empty text', { conversation: '' }, { kind: 'text', text: null }],
	]

	it.each(cases)('stores %s', (_name, content, expected) =>
		withStore((sql) => {
			const result = run(sql, upsert(message({ id: 'M', message: content })))
			expect(result).toMatchObject({ messagesStored: 1, failures: 0, newestMessageAt: T0 * 1000 })
			expect(stored(sql, 'M')).toMatchObject({ waId: 'M', fromMe: false, senderJid: null, ts: T0 * 1000, source: 'live', ...expected })
		}))

	it('indexes a caption and not a message without text', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', message: { imageMessage: { ...media, caption: 'sunset' } } }), message({ id: 'B', at: 1, message: { imageMessage: media } })))
			expect(sql.all('SELECT count(*) AS n FROM messages_fts_docsize')).toEqual([{ n: 1 }])
		}))
})

describe('the raw payload', () => {
	const photo = () => message({ id: 'P', message: { imageMessage: { ...media, caption: 'a photo' }, messageContextInfo: { messageSecret: bytes(32) } } })
	const rawOf = (sql: Sql, id = 'P') => getMessageRaw(sql, getMessageByKey(sql, findChat(sql, [ANN])!.row.id, id)!.id)

	it('is the message as proto.WebMessageInfo, without its thumbnail, and decodes back', () =>
		withStore((sql) => {
			const original = photo()
			run(sql, upsert(original))
			const decoded = proto.WebMessageInfo.decode(rawOf(sql)!)
			expect(decoded.key?.id).toBe('P')
			expect(decoded.message?.imageMessage).toMatchObject({ caption: 'a photo', mimetype: 'image/jpeg' })
			expect(decoded.message?.imageMessage?.jpegThumbnail?.length ?? 0).toBe(0)
			expect(decoded.message?.imageMessage?.mediaKey).toEqual(bytes(32)) // what a download needs
			expect(original.message?.imageMessage?.jpegThumbnail).toEqual(bytes(300)) // the caller's message is as it was
		}))

	it('leaves out the thumbnail of a quoted message too, and encodes a text of 40 characters or more', () =>
		withStore((sql) => {
			const long = 'a long reply that is well over forty characters, which protobufjs writes with utf8Write'
			run(sql, upsert(message({ id: 'Q', message: { extendedTextMessage: { text: long, contextInfo: { stanzaId: 'P', quotedMessage: { imageMessage: media } } } } })))
			const decoded = proto.WebMessageInfo.decode(rawOf(sql, 'Q')!)
			expect(decoded.message?.extendedTextMessage?.text).toBe(long)
			expect(decoded.message?.extendedTextMessage?.contextInfo?.quotedMessage?.imageMessage?.jpegThumbnail?.length ?? 0).toBe(0)
		}))

	it('is kept for every message', () =>
		withStore((sql) => {
			run(sql, upsert(photo(), message({ id: 'T', at: 1, text: 'just text' })))
			expect([rawOf(sql, 'P') !== null, rawOf(sql, 'T') !== null]).toEqual([true, true])
		}))
})

describe('the sender and the time', () => {
	it('stores a group sender as delivered, without the device, and no sender for a direct or a sent message', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'G', chat: GROUP, participant: `${BOB.split('@')[0]}:12@s.whatsapp.net`, text: 'in a group' }), message({ id: 'D', text: 'direct' }), message({ id: 'S', chat: GROUP, fromMe: true, participant: ME, at: 1, text: 'mine' })))
			expect(stored(sql, 'G', GROUP)).toMatchObject({ senderJid: BOB })
			expect(stored(sql, 'D')?.senderJid).toBeNull()
			expect(stored(sql, 'S', GROUP)?.senderJid).toBeNull()
			expect(findChat(sql, [GROUP])?.row.kind).toBe('group')
		}))

	it('takes the receive time for a message with none, and cuts a time in the future back', () =>
		withStore((sql) => {
			const none = message({ id: 'N', text: 'no time', extra: { messageTimestamp: null } })
			const future = message({ id: 'F', text: 'in ms already', extra: { messageTimestamp: (T0 + 1) * 1000 } }) // milliseconds read as seconds
			const result = run(sql, upsert(none, future))
			expect(stored(sql, 'N')?.ts).toBe(RECEIVED)
			expect(stored(sql, 'F')?.ts).toBe(RECEIVED + 60 * 60 * 1000)
			expect(findChat(sql, [ANN])?.row.lastMessageAt).toBe(RECEIVED + 60 * 60 * 1000)
			expect(result.newestMessageAt).toBe(RECEIVED + 60 * 60 * 1000)
		}))
})

describe('the status of a message', () => {
	it('keeps the status of one we sent, as an append of a message of our own arrives, and no status for another one', () =>
		withStore((sql) => {
			run(sql, { 'messages.upsert': { type: 'append', messages: [message({ id: 'S', fromMe: true, text: 'sent', status: Status.PENDING }), message({ id: 'I', at: 1, text: 'incoming', status: Status.DELIVERY_ACK })] } })
			expect(stored(sql, 'S')).toMatchObject({ fromMe: true, status: Status.PENDING })
			expect(stored(sql, 'I')?.status).toBeNull() // another's carries only READ
		}))

	it('keeps READ on an incoming message already read, and does not count it unread', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'R', text: 'read elsewhere', status: Status.READ }), message({ id: 'U', at: 1, text: 'unread' })))
			expect(stored(sql, 'R')?.status).toBe(Status.READ)
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(1)
		}))

	it('takes PLAYED from a receipt folded into a voice note of ours, above READ', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'V', fromMe: true, message: { audioMessage: { ptt: true } }, status: Status.SERVER_ACK, extra: { userReceipt: [{ userJid: BOB, readTimestamp: T0 + 5, playedTimestamp: T0 + 6 }] } })))
			expect(stored(sql, 'V')?.status).toBe(Status.PLAYED)
		}))

	it('takes the highest status from the receipts Baileys folded into a message of ours, and reads none into one of someone else\'s', () =>
		withStore((sql) => {
			const receipts = [{ userJid: BOB, receiptTimestamp: T0 + 5 }, { userJid: ANN, receiptTimestamp: T0 + 6, readTimestamp: T0 + 7 }, { userJid: ME, playedTimestamp: T0 + 9 }]
			run(sql, upsert(message({ id: 'S', fromMe: true, text: 'sent', status: Status.SERVER_ACK, extra: { userReceipt: receipts } }), message({ id: 'I', at: 1, text: 'theirs', extra: { userReceipt: receipts } })))
			expect(stored(sql, 'S')?.status).toBe(Status.READ)
			expect(stored(sql, 'I')?.status).toBeNull()
		}))
})

describe('the unread count', () => {
	it('counts each new incoming message once, and no message of ours', () =>
		withStore((sql) => {
			const events = upsert(message({ id: 'A', text: 'one' }), message({ id: 'B', at: 1, text: 'two' }), message({ id: 'C', at: 2, fromMe: true, text: 'mine' }))
			run(sql, events)
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(2)
			run(sql, upsert(message({ id: 'D', at: 3, text: 'three' })))
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(3)
		}))

	it('does not count a history message, or one with a stub type, as unread', () =>
		withStore((sql) => {
			run(sql, { 'messaging-history.set': { chats: [], contacts: [], messages: [message({ id: 'H', text: 'old' })], isLatest: false } })
			run(sql, upsert(message({ id: 'MC', at: 1, text: 'a note on a missed call', stub: StubType.CALL_MISSED_VOICE })))
			expect(stored(sql, 'MC')).toMatchObject({ kind: 'text' })
			expect(findChat(sql, [ANN])?.row.unreadCount).toBe(0)
		}))
})

describe('what is not stored as a row', () => {
	it('skips a protocol message, a reaction message, a stub and a status update, and says so', () =>
		withStore((sql) => {
			const protocol = message({ id: 'PR', message: { protocolMessage: { type: proto.Message.ProtocolMessage.Type.REVOKE, key: { id: 'X' } } } })
			const reacting = message({ id: 'RM', at: 1, message: { reactionMessage: { key: { id: 'X', remoteJid: ANN }, text: '👍' } } })
			const stub = message({ id: 'ST', at: 2, stub: StubType.GROUP_CHANGE_SUBJECT, extra: { messageStubParameters: ['New'] } })
			const status = message({ id: 'SU', at: 3, chat: 'status@broadcast', participant: ANN, text: 'a status' })
			const result = run(sql, upsert(protocol, reacting, stub, status))
			expect(result).toMatchObject({ messagesStored: 0, skipped: 4, failures: 0 })
			expect(sql.all('SELECT count(*) AS n FROM messages')).toEqual([{ n: 0 }])
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 0 }])
		}))

	it('counts a message with no id as a failure, and still stores the next one', () =>
		withStore((sql) => {
			const nameless = message({ id: '', text: 'no id' })
			const result = run(sql, upsert(nameless, message({ id: 'OK', text: 'fine' })))
			expect(result).toMatchObject({ messagesStored: 1, failures: 1, firstFailure: 'a message key has an id' })
			expect(stored(sql, 'OK')?.text).toBe('fine')
		}))
})

describe('reactions folded into a message by the buffer', () => {
	it('stores the reactions that carry a text, oldest first', () =>
		withStore((sql) => {
			const by = (id: string, from: string) => ({ id, remoteJid: ANN, fromMe: false, participant: from })
			const reactions = [
				{ key: by('R2', BOB), text: '🎉', senderTimestampMs: (T0 + 9) * 1000 },
				{ key: by('R1', ANN), text: '👍', senderTimestampMs: (T0 + 5) * 1000 },
				{ key: by('R3', ME), text: '', senderTimestampMs: (T0 + 7) * 1000 },
			]
			run(sql, upsert(message({ id: 'M', text: 'react to me', extra: { reactions } })))
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['👍', '🎉'])
		}))
})

describe('which chat a message belongs to', () => {
	it('finds a direct chat first seen by phone when it arrives by LID, and the reverse', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', chat: ANN, alt: ANN_LID, text: 'by phone' })))
			expect(findChat(sql, [ANN])?.row).toMatchObject({ jid: ANN, altJid: ANN_LID })
			const byLid = run(sql, upsert(message({ id: 'B', chat: ANN_LID, at: 1, text: 'by LID' })))
			expect(byLid).toMatchObject({ splitChats: 0 })
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 1 }])
			expect(stored(sql, 'B')?.chatId).toBe(findChat(sql, [ANN])?.row.id)
		}))

	it('uses the mapping Baileys stored when a LID arrives with no alternate, and fills the chat from either side', () =>
		withStore(async (sql) => {
			await storeMappings(sql, { lid: ANN_LID, pn: ANN })
			run(sql, upsert(message({ id: 'A', chat: ANN_LID, text: 'by LID' })))
			expect(findChat(sql, [ANN_LID])?.row).toMatchObject({ jid: ANN_LID, altJid: ANN })
			run(sql, upsert(message({ id: 'B', chat: ANN, at: 1, text: 'by phone' })))
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 1 }])
		}))

	it('splits a chat first seen by LID with no mapping, when it later arrives by phone, and counts it once the two forms meet', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', chat: ANN_LID, text: 'by LID' }), message({ id: 'B', chat: ANN, at: 1, text: 'by phone' })))
			expect(sql.all('SELECT count(*) AS n FROM chats')).toEqual([{ n: 2 }])
			const joined = run(sql, upsert(message({ id: 'C', chat: ANN, alt: ANN_LID, at: 2, text: 'by both' }), message({ id: 'D', chat: ANN, alt: ANN_LID, at: 3, text: 'by both again' })))
			expect(joined).toMatchObject({ splitChats: 1 }) // one chat, counted once, however many messages named it
			expect(stored(sql, 'C')?.chatId).toBe(findChat(sql, [ANN])?.row.id) // the first JID decides
		}))

	it('ignores remoteJidAlt on a message we sent, where it may be our own JID', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'S', fromMe: true, chat: ANN, alt: ME_LID, text: 'sent' })))
			expect(findChat(sql, [ANN])?.row.altJid).toBeNull()
			expect(findChat(sql, [ME_LID])).toBeNull()
		}))

	it('puts a message from a broadcast list in the chat with its sender, and ignores remoteJidAlt there', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'BL', chat: '15550009999@broadcast', participant: BOB, alt: ME_LID, text: 'a broadcast' })))
			expect(findChat(sql, [BOB])?.row).toMatchObject({ kind: 'dm', altJid: null })
			expect(findChat(sql, ['15550009999@broadcast'])).toBeNull()
		}))

	it('keeps a newsletter and a group under their own JID', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'N', chat: '120363111111111111@newsletter', text: 'channel' }), message({ id: 'G', chat: GROUP, participant: BOB, alt: ANN, at: 1, text: 'group' })))
			expect(findChat(sql, ['120363111111111111@newsletter'])?.row.kind).toBe('newsletter')
			expect(findChat(sql, [GROUP])?.row).toMatchObject({ kind: 'group', altJid: null })
		}))

	it('writes the chat\'s last message time once, and never lowers it', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', at: 50, text: 'new' })))
			run(sql, upsert(message({ id: 'B', at: 10, text: 'older' })))
			expect(getChat(sql, findChat(sql, [ANN])!.row.id)?.lastMessageAt).toBe((T0 + 50) * 1000)
		}))
})
