import { proto } from 'baileys'
import type { GroupMetadata, WAMessage } from 'baileys'
import { describe, expect, it } from 'vitest'
import { findChat } from '../../src/store/chats'
import { getMessageByKey, getMessageRaw } from '../../src/store/messages'
import { ANN, ANN_LID, BOB, BOB_LID, GROUP, keyOf, message, reaction, run, T0, update, upsert } from '../fixtures/events'
import { withStore } from '../store/helpers'

const stored = (sql: Parameters<Parameters<typeof withStore>[0]>[0], id: string, jid = ANN) => getMessageByKey(sql, findChat(sql, [jid])!.row.id, id)

describe('messages that are plain objects, not protobuf instances', () => {
	it('stores them, with their raw payload, as Baileys would hand over a message built by hand', () =>
		withStore((sql) => {
			const long = 'a plain object message that is long enough to need the utf8Write shim'
			const plain = { key: { remoteJid: ANN, fromMe: true, id: 'PLAIN' }, messageTimestamp: T0, status: proto.WebMessageInfo.Status.PENDING, message: { conversation: long } } as WAMessage
			expect(run(sql, upsert(plain))).toMatchObject({ messagesStored: 1, failures: 0 })
			expect(stored(sql, 'PLAIN')).toMatchObject({ text: long, status: proto.WebMessageInfo.Status.PENDING })
			const raw = getMessageRaw(sql, stored(sql, 'PLAIN')!.id)
			expect(proto.WebMessageInfo.decode(raw!).message?.conversation).toBe(long)
		}))

	it('counts a message that has an id and no chat, and goes on', () =>
		withStore((sql) => {
			const result = run(sql, upsert({ key: { id: 'LOST' }, message: { conversation: 'where to?' } }, message({ id: 'OK', text: 'fine' })))
			expect(result).toMatchObject({ messagesStored: 1, failures: 1 })
			expect(result.firstFailure).toContain('remoteJid')
		}))
})

describe('content that is thin', () => {
	it('clears the text for an edit with nothing in it, and keeps no mime type for a file with none', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'E', text: 'to be emptied' }), message({ id: 'F', at: 1, message: { documentMessage: { fileName: 'a.bin' } } })))
			run(sql, { 'messages.update': [update(keyOf('E'), { message: { editedMessage: { message: {} } }, messageTimestamp: T0 + 9 })] })
			expect(stored(sql, 'E')).toMatchObject({ text: null, editedAt: (T0 + 9) * 1000 })
			expect(stored(sql, 'F')).toMatchObject({ kind: 'document', mediaMime: null, mediaName: 'a.bin', mediaSize: null })
		}))
})

describe('updates that are thin', () => {
	it('counts an update that names no message id, and a receipt that names no user', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', fromMe: true, text: 'sent' })))
			const result = run(sql, { 'messages.update': [{ key: { remoteJid: ANN }, update: { status: proto.WebMessageInfo.Status.DELIVERY_ACK } }], 'message-receipt.update': [{ key: keyOf('M', ANN, true), receipt: { receiptTimestamp: T0 + 1 } }, { key: { remoteJid: ANN }, receipt: { receiptTimestamp: 1 } }] })
			expect(result).toMatchObject({ failures: 2, firstFailure: 'an update names a message id' })
			expect(stored(sql, 'M')?.status).toBe(proto.WebMessageInfo.Status.DELIVERY_ACK) // a receipt with no user is a receipt of someone
		}))

	it('orders reactions that carry one time by who sent them, so any order stores the same list', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'M', text: 'react' })))
			const same = (id: string, from: string, text: string) => reaction(keyOf('M'), text, 5, keyOf(id, ANN, false, { participant: from }))
			run(sql, { 'messages.reaction': [same('R1', BOB, 'b'), same('R2', ANN, 'a')] })
			expect(stored(sql, 'M')?.reactions?.map((r) => r.text)).toEqual(['a', 'b']) // ANN sorts before BOB
		}))

	it('counts a chat split in two rows once, from the update that names both forms', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A', chat: ANN_LID, text: 'by LID' }), message({ id: 'B', chat: ANN, at: 1, text: 'by phone' })))
			const result = run(sql, { 'messages.update': [update(keyOf('B', ANN, false, { remoteJidAlt: ANN_LID }), { status: proto.WebMessageInfo.Status.READ })] })
			expect(result.splitChats).toBe(1)
		}))
})

describe('a group of participants who are admins', () => {
	it('reads admin and superadmin flags and the owner where it has one', () =>
		withStore((sql) => {
			const group = (over: Partial<GroupMetadata>): GroupMetadata => ({ id: GROUP, subject: 'G', owner: undefined, participants: [{ id: ANN, isSuperAdmin: true }, { id: BOB, isAdmin: true }, { id: BOB_LID }], ...over })
			run(sql, { 'groups.upsert': [group({ ownerPn: ANN })] })
			expect(findChat(sql, [GROUP])?.row.groupMeta).toMatchObject({ owner: ANN, participants: [{ admin: 'superadmin' }, { admin: 'admin' }, { admin: null }] })
			run(sql, { 'groups.upsert': [group({})] })
			expect(findChat(sql, [GROUP])?.row.groupMeta?.owner).toBeNull()
		}))
})
