import { jidNormalizedUser } from 'baileys'
import type { BaileysEventEmitter, BaileysEventMap, BufferedEventData, Chat, ChatUpdate } from 'baileys'
import type { Sql } from '../db/sql'
import { findChat } from '../store/chats'
import type { ChatRow } from '../store/types'
import { storedOtherForm } from './auth-store'

type Conditional = NonNullable<ChatUpdate['conditional']>

interface Held {
	seq: number // arrival order across every chat and JID form: one chat's updates can be held under both forms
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

const newestChat = (sql: Sql): number => sql.all<{ newest: number }>('SELECT coalesce(max(id), 0) AS newest FROM chats').reduce((_, { newest }) => newest, 0)

/** Every form of the chats created after `after`, the other one through the mapping stored now: the chats a held update can have found since the last look. */
const chatsAfter = (sql: Sql, after: number): Set<string> =>
	new Set(
		sql
			.all<{ jid: string; alt: string | null }>('SELECT jid, alt_jid AS alt FROM chats WHERE id > ?', after)
			.flatMap(({ jid, alt }) => [jid, alt, storedOtherForm(sql, jid)].filter((form): form is string => form !== null)),
	)

/**
 * App state's chat updates (archive, pin, mute, marked unread), judged against the store instead of Baileys' buffer. With `isInitialSync` true, the
 * first sync's and the service's own call, `processSyncAction` gives each a `conditional` that looks for the chat in the buffer, and the buffer holds an
 * update whose chat it does not hold until it is destroyed (`Utils/event-buffer.js` about 82-89 and 311-331); the ticks' flushes have long moved the
 * chats to the store, and an update emitted while nothing buffers goes on with its test unread. So each is taken out of the emit: one whose chat is
 * stored is judged by its own test against the stored chat, then passed on plain or dropped; one whose chat is not stored is held. Any later update
 * for a chat with updates held, plain or not, is held behind them, so a live change is never overwritten by an older one. `settle`, after every map
 * ingest wrote, looks only at the chats created since its last look and judges the held updates whose chat is among them, handing what passes to
 * `write`, which writes it at once; `release`, at the socket's end, judges every update still held and writes the rest too, for ingest to count in
 * `unknownChats`. Both let go in arrival order. A held update found only through a mapping or an `alt_jid` learned after its chat was stored, or
 * whose chat reused the id of the newest chat, deleted in the same map, waits for `release`. With nothing held, neither reads anything. Judging every held update after every map read 4 rows each a map: 17.9 million rows for one first sync (`test/sync-reads.test.ts`).
 */
export const judgeChatState = (ev: Pick<BaileysEventEmitter, 'emit'>, sql: Sql, write: (updates: ChatUpdate[]) => void): ChatState => {
	const held = new Map<string, Held[]>() // by the JID each came under
	let arrived = 0
	let looked = 0 // the newest chat when the first update was held: only a chat created after it can bring a held update's chat
	const emit = ev.emit.bind(ev)
	const passes = ({ update, holds }: Pick<Held, 'update' | 'holds'>, row: ChatRow): ChatUpdate[] => (holds(holding(update.id, row)) ? [update] : [])
	const waiting = (id: ChatUpdate['id']): boolean => formsOf(sql, id).some((form) => held.has(form))
	const hold = (update: ChatUpdate, holds: Conditional): ChatUpdate[] => {
		const jid = jidNormalizedUser(update.id ?? undefined)
		if (held.size === 0) looked = newestChat(sql)
		held.set(jid, [...(held.get(jid) ?? []), { seq: arrived++, update, holds }])
		return []
	}
	const take = (updates: ChatUpdate[]): ChatUpdate[] =>
		updates.flatMap((each) => {
			const { conditional, ...update } = each
			try {
				if (held.size > 0 && waiting(update.id)) return hold(update, conditional ?? always)
				if (!conditional) return [each]
				const row = storedChat(sql, update.id)
				return row === null ? hold(update, conditional) : passes({ update, holds: conditional }, row)
			} catch {
				return [each] // what cannot be judged goes on as Baileys hands it when nothing buffers
			}
		})
	/** Judges and lets go the held updates of these chats, in the order they arrived: those of a chat still not stored go on as they are, for ingest to count. */
	const judge = (chats: [string, Held[]][]): void => {
		const ready = chats.flatMap(([jid, each]) => {
			held.delete(jid)
			try {
				const row = storedChat(sql, jid)
				return each.map((one) => ({ seq: one.seq, out: row === null ? [one.update] : passes(one, row) }))
			} catch {
				return each.map((one) => ({ seq: one.seq, out: [one.update] }))
			}
		})
		const updates = ready.sort((a, b) => a.seq - b.seq).flatMap(({ out }) => out) // one chat under both forms is two keys: a later update under the first form must not pass one under the second
		if (updates.length > 0) write(updates)
	}
	ev.emit = <T extends keyof BaileysEventMap>(event: T, data: BaileysEventMap[T]): boolean => {
		if (event !== 'chats.update' || (held.size === 0 && !(data as ChatUpdate[]).some((each) => each.conditional))) return emit(event, data)
		const left = take(data as ChatUpdate[])
		return left.length > 0 ? emit('chats.update', left) : false // an empty update would still reach ev.process as a map of its own, one per mutation
	}
	return {
		settle: () => {
			if (held.size === 0) return
			const jids = chatsAfter(sql, looked)
			looked = newestChat(sql)
			if (jids.size > 0) judge([...held].filter(([jid]) => jids.has(jid))) // each is stored: it is among them, by either form
		},
		release: () => judge([...held]),
	}
}
