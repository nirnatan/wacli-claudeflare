import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import type { proto } from 'baileys'
import { Sql } from '../../src/db/sql'
import { ensureChat, updateChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'
import { chatKey, messageKey } from '../../src/store/ids'
import { editMessage, insertMessage, revokeMessage, setMessageReactions } from '../../src/store/messages'
import type { ChatId, EpochMs, MessageId, NewMessage } from '../../src/store/types'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../../src/wa/sync-state'
import { ANN, ANN_LID, BOB, GROUP } from '../fixtures/events'
import { api } from '../helpers'

/** Made-up numbers and names only. */
export const STRANGER_LID = '86420864208642@lid' // a group member the contacts do not know
export const CY = '15550003333@s.whatsapp.net' // a chat with no message
export const T = 1_765_584_000_000
export const SYNCED_AT = T + 60_000
export const iso = (ms: number): string => new Date(ms).toISOString()
export const LONG_TEXT = `${'The trip needs a plan before anyone books. '.repeat(40)}Whoever finds the needle first wins. ${'Then we all go home and sleep well. '.repeat(40)}` // an essay: longer than a list shows

const LABELS = ['hello', 'reply', 'edited', 'revoked', 'photo', 'quoting', 'orphan', 'ghost', 'ping', 'who', 'drive', 'count', 'long'] as const
type Label = (typeof LABELS)[number]

export interface Seeded {
	ann: string // chat keys
	bob: string
	group: string
	empty: string
	m: Record<Label, string> // message keys by label
}

const ms = (value: number): EpochMs => value as EpochMs

const reaction = (text: string, by: { fromMe: boolean; jid?: string }, at: number): proto.IReaction => ({
	key: { remoteJid: ANN_LID, fromMe: by.fromMe, id: `R${at}`, ...(by.jid ? { participant: by.jid } : {}) },
	text,
	senderTimestampMs: T + at,
})

/**
 * Four chats written through the store's own functions: a conversation with Ann (held under her LID, her phone number as its alt) with a
 * quote, an edit, a revoke, a photo and reactions; one with Bob; a group of three with a member the contacts do not know; and a chat with no message.
 */
export async function seedReadAccount(account: string, { syncedAt = SYNCED_AT }: { syncedAt?: number | null } = {}): Promise<Seeded> {
	const seeded = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
		const sql = new Sql(state.storage)
		upsertContact(sql, { jids: [ANN_LID, ANN], savedName: 'Ann Example', pushName: 'Annie' }, 1)
		upsertContact(sql, { jids: [BOB], pushName: 'Bob P' }, 1)
		upsertContact(sql, { jids: [CY], verifiedName: 'Cy Shop' }, 1) // a name only a business gives
		upsertContact(sql, { jids: [STRANGER_LID] }, 1) // a contact with no name at all
		const ann = ensureChat(sql, [ANN_LID, ANN], 1).row.id
		const bob = ensureChat(sql, [BOB], 1).row.id
		const group = ensureChat(sql, [GROUP], 1).row.id
		const empty = ensureChat(sql, [CY], 1).row.id
		const m = {} as Record<Label, number>
		const add = (label: Label, chatId: ChatId, at: number, body: string | null, extra: Partial<NewMessage> = {}) => {
			m[label] = insertMessage(sql, { chatId, waId: label.toUpperCase(), fromMe: false, ts: ms(T + at), kind: body === null ? 'image' : 'text', text: body, source: 'live', ...extra }).id
		}
		add('hello', ann, 0, 'hello from Ann about the picnic', { raw: new Uint8Array([7, 7, 7]) }) // bytes no response may carry
		add('reply', ann, 1_000, 'sounds great, see you at the picnic', { fromMe: true })
		add('edited', ann, 2_000, 'can you bring plates')
		add('revoked', ann, 4_000, 'oops wrong chat')
		add('photo', ann, 6_000, 'the park gate', { kind: 'image', mediaMime: 'image/jpeg', mediaSize: 2_048 })
		add('quoting', ann, 7_000, 'which picnic?', { fromMe: true, quotedWaId: 'HELLO' })
		add('orphan', ann, 8_000, 'as I said', { quotedWaId: 'GONE' })
		add('ghost', ann, 8_500, 'about that oops', { quotedWaId: 'REVOKED' }) // quotes a message that was deleted for everyone
		add('ping', bob, 9_000, 'ping')
		add('who', group, 10_000, 'who is driving', { senderJid: ANN_LID })
		add('drive', group, 11_000, 'I can drive', { senderJid: BOB, quotedWaId: 'WHO' })
		add('count', group, 12_000, 'count me in', { senderJid: STRANGER_LID })
		add('long', group, 13_000, LONG_TEXT, { senderJid: BOB })
		editMessage(sql, ann, 'EDITED', { text: 'can you bring plates and cups', editedAt: ms(T + 3_000) })
		revokeMessage(sql, ann, 'REVOKED', ms(T + 5_000))
		setMessageReactions(sql, ann, 'QUOTING', [reaction('👍', { fromMe: false, jid: ANN_LID }, 7_500), reaction('❤️', { fromMe: true }, 7_600)])
		setMessageReactions(sql, ann, 'HELLO', [{ key: { remoteJid: ANN, fromMe: false, id: 'R1' }, text: '😂', senderTimestampMs: T + 500 }, { text: '🙏' }, { key: { remoteJid: ANN, fromMe: false, id: 'R2' }, text: '' }]) // a one-to-one reaction has no participant; one has no key or time; an empty one is a removal
		updateChat(sql, ann, { lastMessageAt: T + 8_500, unreadCount: 2, pinnedAt: T }, 1)
		updateChat(sql, bob, { lastMessageAt: T + 9_000, unreadCount: 1 }, 1)
		updateChat(
			sql,
			group,
			{
				name: 'Trip planning',
				lastMessageAt: T + 13_000,
				groupMeta: {
					subject: 'Trip planning',
					description: 'Where and when',
					owner: ANN_LID,
					addressingMode: 'lid',
					participants: [
						{ jid: ANN_LID, altJid: ANN, admin: 'admin' },
						{ jid: BOB, altJid: null, admin: 'superadmin' },
						{ jid: STRANGER_LID, altJid: null, admin: null },
					],
				},
			},
			1,
		)
		if (syncedAt !== null) new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, lastSuccessAt: syncedAt })
		return { ann, bob, group, empty, m }
	})
	await abortAllDurableObjects() // the object reads sync_state at startup
	return {
		ann: chatKey(seeded.ann),
		bob: chatKey(seeded.bob),
		group: chatKey(seeded.group),
		empty: chatKey(seeded.empty),
		m: Object.fromEntries(LABELS.map((label) => [label, messageKey(seeded.m[label] as MessageId)])) as Seeded['m'],
	}
}

type ApiInit = NonNullable<Parameters<typeof api>[1]>

export const get = (account: string, path: string, init: ApiInit = {}) => api(`/v1/accounts/${account}${path}`, init)

export const post = (account: string, path: string, body: unknown) => api(`/v1/accounts/${account}${path}`, { method: 'POST', body: JSON.stringify(body) })
