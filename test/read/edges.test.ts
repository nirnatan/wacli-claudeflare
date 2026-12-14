import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import { ensureChat, updateChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'
import { messageKey } from '../../src/store/ids'
import { insertMessage } from '../../src/store/messages'
import type { ChatId, EpochMs } from '../../src/store/types'
import { get } from './fixture'

// Made-up identities only. What a name is called, and what a message says about its sender, when the store knows less than the usual fixture.
const ACCOUNT = 'read-edges'
const LID_A = '11112223334441@lid'
const PN_A = '15550006001@s.whatsapp.net'
const PN_B = '15550006002@s.whatsapp.net'
const PN_C = '15550006003@s.whatsapp.net'
const GROUP_D = '120363000000000011@g.us'
const GROUP_E = '120363000000000012@g.us'
const GROUP_F = '120363000000000013@g.us'
const NEWSLETTER = '120363000000000014@newsletter'
const T = 1_765_584_000_000

let ids: { orphan: string; unsigned: string; newsletterChat: string; groupE: string; sizeOnly: string }

beforeAll(async () => {
	ids = await runInDurableObject(env.ACCOUNT.getByName(ACCOUNT), (_instance, state) => {
		const sql = new Sql(state.storage)
		upsertContact(sql, { jids: [PN_A], savedName: 'Via Alt', verifiedName: 'Business', pushName: 'Push' }, 1) // the saved name wins; the chat is held under a LID the contact lacks
		upsertContact(sql, { jids: ['11112223334442@lid'], verifiedName: 'Verified', pushName: 'Push' }, 1) // the verified name beats the push name
		ensureChat(sql, [LID_A, PN_A], 1)
		const named = ensureChat(sql, [PN_B], 1).row.id
		updateChat(sql, named, { name: 'WhatsApp Name' }, 1) // a chat name, and no contact
		ensureChat(sql, [PN_C], 1) // nothing at all
		const groupD = ensureChat(sql, [GROUP_D], 1).row.id
		updateChat(sql, groupD, { groupMeta: { subject: 'Only In Meta', description: null, owner: null, addressingMode: null, participants: [] } }, 1)
		const groupE = ensureChat(sql, [GROUP_E], 1).row.id
		const groupF = ensureChat(sql, [GROUP_F], 1).row.id
		updateChat(sql, groupF, { name: 'Named Group' }, 1)
		const newsletter = ensureChat(sql, [NEWSLETTER], 1).row.id
		const base = { fromMe: false, kind: 'text', source: 'live' } as const
		const unsigned = insertMessage(sql, { ...base, chatId: groupE, waId: 'U1', ts: T as EpochMs, text: 'a group message with no sender' }).id
		const broadcast = insertMessage(sql, { ...base, chatId: newsletter, waId: 'N1', ts: (T + 1) as EpochMs, text: 'a post' }).id
		const sizeOnly = insertMessage(sql, { ...base, chatId: groupE, waId: 'S1', ts: (T + 3) as EpochMs, kind: 'sticker', text: null, senderJid: PN_C, mediaSize: 99 }).id
		const orphan = insertMessage(sql, { ...base, chatId: 424_242 as ChatId, waId: 'O1', ts: (T + 2) as EpochMs, text: 'a message whose chat is gone' }).id
		return { sizeOnly: messageKey(sizeOnly), orphan: messageKey(orphan), unsigned: messageKey(unsigned), newsletterChat: messageKey(broadcast), groupE: String(groupE) }
	})
}, 30_000)

const json = async (res: Response): Promise<any> => res.json()

describe('the names of chats', () => {
	it('names each kind of chat the way the plan says, and leaves a chat nothing names without one', async () => {
		const body = await json(await get(ACCOUNT, '/chats'))
		const nameOf = Object.fromEntries(body.items.map((chat: { jid: string; name: string | null }) => [chat.jid, chat.name]))
		expect(nameOf).toEqual({
			[LID_A]: 'Via Alt', // by the contact of its other form
			[PN_B]: 'WhatsApp Name', // by WhatsApp's name for the chat, when no contact has one
			[PN_C]: null,
			[GROUP_D]: 'Only In Meta', // by the subject in its stored group details
			[GROUP_E]: null,
			[GROUP_F]: 'Named Group',
			[NEWSLETTER]: null,
		})
	})

	it('gives a contact the saved name first, then the verified one, then the name it gave WhatsApp', async () => {
		const body = await json(await get(ACCOUNT, '/contacts'))
		expect(body.items.map((contact: { name: string }) => contact.name)).toEqual(['Via Alt', 'Verified'])
	})

	it('has no group details for a group the service stored none for', async () => {
		const body = await json(await get(ACCOUNT, `/chats/chat_${ids.groupE}`))
		expect(body.item).toMatchObject({ kind: 'group', group: null })
	})
})

describe('who sent a message', () => {
	it('is nobody for an incoming group message that names no sender', async () => {
		const item = (await json(await get(ACCOUNT, `/messages/${ids.unsigned}`))).item
		expect(item.from).toEqual({ me: false })
		expect(item).not.toHaveProperty('chatName')
	})

	it('is the newsletter itself for a post in one', async () => {
		expect((await json(await get(ACCOUNT, `/messages/${ids.newsletterChat}`))).item).toEqual(expect.objectContaining({ from: { jid: NEWSLETTER, me: false } }))
	})

	it('is nobody, and the chat has no name, for a message whose chat is gone', async () => {
		const item = (await json(await get(ACCOUNT, `/messages/${ids.orphan}`))).item
		expect(item.from).toEqual({ me: false })
		expect(item).not.toHaveProperty('chatName')
	})
})

describe('media details', () => {
	it('leaves media out of a list when the store knows only its size, and messages.get gives the size', async () => {
		const listed = (await json(await get(ACCOUNT, `/chats/chat_${ids.groupE}/messages`))).items.find((m: { id: string }) => m.id === ids.sizeOnly)
		expect(listed).toEqual({ id: ids.sizeOnly, chat: `chat_${ids.groupE}`, time: new Date(T + 3).toISOString(), from: { jid: PN_C, me: false }, kind: 'sticker' })
		expect((await json(await get(ACCOUNT, `/messages/${ids.sizeOnly}`))).item.media).toEqual({ size: 99 })
	})
})

describe('a person held as two contact rows', () => {
	const account = 'read-split-names'
	const PN = '15550006010@s.whatsapp.net'
	const LID = '11112223334450@lid'
	let chats: { dm: string; group: string }

	beforeAll(async () => {
		chats = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			upsertContact(sql, { jids: [PN], pushName: 'Pushy' }, 1) // learned before the mapping: two rows, never merged
			upsertContact(sql, { jids: [LID], savedName: 'Saved Sam' }, 1)
			const dm = ensureChat(sql, [PN, LID], 1).row.id
			const group = ensureChat(sql, [GROUP_D], 1).row.id
			updateChat(sql, group, { groupMeta: { subject: 'G', description: null, owner: null, addressingMode: 'lid', participants: [{ jid: PN, altJid: LID, admin: null }] } }, 1)
			return { dm: `chat_${dm}`, group: `chat_${group}` }
		})
	})

	it('names the chat by the saved name on either row before a push name on the other', async () => {
		expect((await json(await get(account, `/chats/${chats.dm}`))).item.name).toBe('Saved Sam')
	})

	it('names a group member the same way', async () => {
		expect((await json(await get(account, `/chats/${chats.group}`))).item.group.participants).toEqual([{ jid: PN, altJid: LID, name: 'Saved Sam', admin: null }])
	})
})
