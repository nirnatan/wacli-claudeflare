import { jidNormalizedUser } from 'baileys'
import type { BaileysEventEmitter, BaileysEventMap, BufferedEventData, Chat, ChatUpdate } from 'baileys'
import type { Sql } from '../db/sql'
import { findChat } from '../store/chats'
import type { ChatRow } from '../store/types'
import { storedOtherForm } from './auth-store'

type Conditional = NonNullable<ChatUpdate['conditional']>

interface Held {
	jid: string // the chat's JID as it came, normalized
	update: ChatUpdate // the update without its conditional
	holds: Conditional // Baileys' own test, which reads the chat's last message time against the mutation's message range
}

const always: Conditional = () => true // a plain update held behind an earlier one for its chat

export interface ChatState {
	settle: () => void // after each map ingest wrote: writes what now finds its chat
	release: () => void // at the socket's end: writes everything held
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

/** Both forms of this JID that the store knows. */
const formsOf = (sql: Sql, id: ChatUpdate['id']): string[] => {
	const jid = jidNormalizedUser(id ?? undefined) // '' for none, which matches no row
	return [jid, storedOtherForm(sql, jid) ?? jid]
}

/** The stored chat of either form of this JID, as ingest finds it. */
const storedChat = (sql: Sql, id: ChatUpdate['id']): ChatRow | null => findChat(sql, formsOf(sql, id))?.row ?? null

/**
 * App state's chat updates (archive, pin, mute, marked unread), judged against the store instead of Baileys' buffer. With `isInitialSync` true, the
 * first sync's and the service's own call, `processSyncAction` gives each a `conditional` that looks for the chat in the buffer, and the buffer holds an
 * update whose chat it does not hold until it is destroyed (`Utils/event-buffer.js` about 82-89 and 311-331); the ticks' flushes have long moved the
 * chats to the store, and an update emitted while nothing buffers goes on with its test unread. So each is taken out of the emit: one whose chat is
 * stored is judged by its own test against the stored chat, then passed on plain or dropped; one whose chat is not stored is held. Any later update
 * for a chat with updates held, plain or not, is held behind them, so a live change is never overwritten by an older one. `settle`, after every map
 * ingest wrote, judges the held updates whose chat is now stored and hands what passes to `write`, which writes it at once; `release`, at the socket's
 * end, writes the rest too, for ingest to count in `unknownChats`. With nothing held, neither reads anything.
 */
export const judgeChatState = (ev: Pick<BaileysEventEmitter, 'emit'>, sql: Sql, write: (updates: ChatUpdate[]) => void): ChatState => {
	let held: Held[] = []
	const emit = ev.emit.bind(ev)
	const passes = ({ update, holds }: Pick<Held, 'update' | 'holds'>, row: ChatRow): ChatUpdate[] => (holds(holding(update.id, row)) ? [update] : [])
	const waiting = (id: ChatUpdate['id']): boolean => {
		const forms = formsOf(sql, id)
		return held.some((each) => forms.includes(each.jid))
	}
	const hold = (update: ChatUpdate, holds: Conditional): ChatUpdate[] => {
		held.push({ jid: jidNormalizedUser(update.id ?? undefined), update, holds })
		return []
	}
	const take = (updates: ChatUpdate[]): ChatUpdate[] =>
		updates.flatMap((each) => {
			const { conditional, ...update } = each
			try {
				if (held.length > 0 && waiting(update.id)) return hold(update, conditional ?? always)
				if (!conditional) return [each]
				const row = storedChat(sql, update.id)
				return row === null ? hold(update, conditional) : passes({ update, holds: conditional }, row)
			} catch {
				return [each] // what cannot be judged goes on as Baileys hands it when nothing buffers
			}
		})
	const judgeHeld = (atEnd: boolean): void => {
		const still: Held[] = []
		const ready = held.flatMap((each) => {
			try {
				const row = storedChat(sql, each.update.id)
				if (row !== null) return passes(each, row)
				if (atEnd) return [each.update]
				still.push(each)
				return []
			} catch {
				return [each.update]
			}
		})
		held = still
		if (ready.length > 0) write(ready)
	}
	ev.emit = <T extends keyof BaileysEventMap>(event: T, data: BaileysEventMap[T]): boolean =>
		event === 'chats.update' && (held.length > 0 || (data as ChatUpdate[]).some((each) => each.conditional)) ? emit('chats.update', take(data as ChatUpdate[])) : emit(event, data)
	return {
		settle: () => {
			if (held.length > 0) judgeHeld(false)
		},
		release: () => judgeHeld(true),
	}
}
