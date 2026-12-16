import { jidNormalizedUser } from 'baileys'
import type { BaileysEventEmitter, BaileysEventMap, BufferedEventData, Chat, ChatUpdate } from 'baileys'
import type { Sql } from '../db/sql'
import { findChat } from '../store/chats'
import type { ChatRow } from '../store/types'
import { storedOtherForm } from './auth-store'

type Conditional = NonNullable<ChatUpdate['conditional']>

interface Held {
	update: ChatUpdate // the update without its conditional
	holds: Conditional // Baileys' own test, which reads the chat's last message time against the mutation's message range
}

/** A buffer holding only this chat, in the two places Baileys' conditional looks (`Utils/chat-utils.js` about 849-858), under the id the conditional closes over. */
const holding = (id: ChatUpdate['id'], row: ChatRow): BufferedEventData => ({
	historySets: { chats: { [`${id}`]: { id: row.jid, lastMessageRecvTimestamp: Math.floor(row.lastMessageAt / 1000) } satisfies Chat }, contacts: {}, messages: {}, empty: false, isLatest: false },
	chatUpserts: {},
	chatUpdates: {},
	chatDeletes: new Set(),
	contactUpserts: {},
	contactUpdates: {},
	messageUpserts: {},
	messageUpdates: {},
	messageDeletes: {},
	messageReactions: {},
	messageReceipts: {},
	groupUpdates: {},
})

/** The stored chat of either form of this JID, as ingest finds it. */
const storedChat = (sql: Sql, id: ChatUpdate['id']): ChatRow | null => {
	const jid = jidNormalizedUser(id ?? undefined) // '' for none, which matches no row
	return findChat(sql, [jid, storedOtherForm(sql, jid) ?? jid])?.row ?? null
}

/**
 * App state's chat updates (archive, pin, mute, marked unread), judged against the store instead of Baileys' buffer. With `isInitialSync` true, the
 * first sync's and the service's own call, `processSyncAction` gives each a `conditional` that looks for the chat in the buffer, and the buffer holds an
 * update whose chat it does not hold until it is destroyed (`Utils/event-buffer.js` about 82-89 and 311-331); the ticks' flushes have long moved the
 * chats to the store, and an update emitted while nothing buffers goes on with its test unread. So each is taken out of the emit: one whose chat is
 * stored is judged by its own test against the stored chat, then passed on plain or dropped; one whose chat is not stored is kept for `release`, at the
 * socket's end, which judges the same way and passes on what is still unmatched for ingest to count in `unknownChats`. Every update app state carries
 * is a state, not a step, so one that also reaches ingest through Baileys' buffer writes the same values twice.
 */
export const judgeChatState = (ev: Pick<BaileysEventEmitter, 'emit'>, sql: Sql): { release: () => void } => {
	const held: Held[] = []
	const emit = ev.emit.bind(ev)
	const passes = ({ update, holds }: Held, row: ChatRow): ChatUpdate[] => (holds(holding(update.id, row)) ? [update] : [])
	const take = (updates: ChatUpdate[]): ChatUpdate[] =>
		updates.flatMap((each) => {
			if (!each.conditional) return [each]
			const { conditional, ...update } = each
			try {
				const row = storedChat(sql, update.id)
				if (row !== null) return passes({ update, holds: conditional }, row)
				held.push({ update, holds: conditional })
				return []
			} catch {
				return [each] // what cannot be judged goes on as Baileys hands it when nothing buffers
			}
		})
	ev.emit = <T extends keyof BaileysEventMap>(event: T, data: BaileysEventMap[T]): boolean =>
		event === 'chats.update' && (data as ChatUpdate[]).some((each) => each.conditional) ? emit('chats.update', take(data as ChatUpdate[])) : emit(event, data)
	return {
		release() {
			const updates = held.splice(0).flatMap((each) => {
				try {
					const row = storedChat(sql, each.update.id)
					return row === null ? [each.update] : passes(each, row)
				} catch {
					return [each.update]
				}
			})
			if (updates.length > 0) emit('chats.update', updates)
		},
	}
}
