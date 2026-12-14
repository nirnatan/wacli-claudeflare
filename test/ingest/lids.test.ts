import { describe, expect, it } from 'vitest'
import { lidsNeeded, resolveLids } from '../../src/ingest/lids'
import { ANN, ANN_LID, BOB, BOB_LID, chat, edit, GROUP, keyOf, message, reaction, upsert } from '../fixtures/events'

const LID3 = '55566677788899@lid'
const LID4 = '44455566677788@lid'
const LID5 = '33344455566677@lid'

describe('lidsNeeded', () => {
	it('names each LID a chat is stored under, once, from every event that names a chat', () => {
		const events = {
			...upsert(message({ id: 'A', chat: ANN_LID, text: 'one' }), message({ id: 'B', chat: ANN_LID, at: 1, text: 'two' }), message({ id: 'C', chat: ANN, text: 'phone' }), message({ id: 'D', chat: GROUP, participant: BOB_LID, text: 'a LID is the sender, not the chat' })),
			'messaging-history.set': { chats: [chat({ id: BOB_LID, lidJid: LID3 })], contacts: [], messages: [message({ id: 'H', chat: LID4, text: 'old' })], isLatest: true },
			'messages.update': [edit('X', 'e', 1, LID5)],
			'messages.reaction': [reaction(keyOf('X', ANN_LID), '👍', 1)],
			'message-receipt.update': [{ key: keyOf('X', '66677788899900@lid'), receipt: {} }],
			'messages.delete': { keys: [keyOf('X', '77788899900011@lid')] },
			'chats.update': [{ id: '88899900011122@lid' }, { id: BOB }],
			'chats.upsert': [chat({ id: '99900011122233@lid' })],
			'chats.delete': ['00011122233344@lid'],
		}
		expect(lidsNeeded(events).sort()).toEqual([ANN_LID, BOB_LID, LID3, LID4, LID5, '66677788899900@lid', '77788899900011@lid', '88899900011122@lid', '99900011122233@lid', '00011122233344@lid'].sort())
	})

	it('names the LID of a delete of a whole chat, and skips a key with no JID, which the item guard counts', () => {
		expect(lidsNeeded({ 'messages.delete': { jid: ANN_LID, all: true } })).toEqual([ANN_LID])
		expect(lidsNeeded({ 'messages.update': [{ key: {}, update: {} }], 'messages.reaction': [{ key: undefined as never, reaction: {} }] })).toEqual([])
		expect(lidsNeeded({})).toEqual([])
	})
})

describe('resolveLids', () => {
	it('asks the lookup for each LID once, and keeps the answers it has, with the device suffix as Baileys gives it', async () => {
		const asked: string[] = []
		const found = await resolveLids(upsert(message({ id: 'A', chat: ANN_LID, text: 'one' }), message({ id: 'B', chat: BOB_LID, text: 'two' }), message({ id: 'C', chat: LID3, text: 'three' }), message({ id: 'D', chat: ANN_LID, text: 'four' })), async (lid) => {
			asked.push(lid)
			if (lid === ANN_LID) return `${ANN.split('@')[0]}:0@s.whatsapp.net`
			if (lid === BOB_LID) throw new Error('lookup failed')
			return undefined
		})
		expect(asked.sort()).toEqual([ANN_LID, BOB_LID, LID3].sort())
		expect([...found]).toEqual([[ANN_LID, `${ANN.split('@')[0]}:0@s.whatsapp.net`]])
	})
})
