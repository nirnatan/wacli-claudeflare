import { getChatId, isJidBroadcast, isJidStatusBroadcast, isLidUser, isPnUser, jidNormalizedUser } from 'baileys'
import type { WAMessageKey } from 'baileys'
import type { Sql } from '../db/sql'
import { describeError } from '../wa/errors'
import { ensureChat, findChat, normalizeJids, chatKindOf } from '../store/chats'
import { updateChat } from '../store/chats'
import type { ChatId, ChatPatch, ChatRow } from '../store/types'
import type { HistoryStop, IngestOptions, IngestResult } from './types'

/** What one chat is to change when the call ends: written once, however many items touched it. */
interface Pending {
	patch: Omit<ChatPatch, 'unreadCount'>
	set: number | null // an absolute count (a history chat), which wins over the additions: the same map written again must give the same count
	add: number // new incoming messages stored, minus reads from another device
	atLeast: number // 1 after a chat marked unread
}

const newPending = (): Pending => ({ patch: {}, set: null, add: 0, atLeast: 0 })

export const emptyResult = (): IngestResult => ({
	events: 0,
	messagesStored: 0,
	historyStored: 0,
	historySkipped: 0,
	historyStopped: null,
	skipped: 0,
	unmatchedUpdates: 0,
	unknownChats: 0,
	splitChats: 0,
	splitContacts: 0,
	failures: 0,
	firstFailure: null,
	newestMessageAt: null,
	rowsWritten: 0,
})

/** The state of one `ingest` call, shared by the handlers: the counters, the LID mappings, and each chat's pending update. */
export class Run {
	readonly result = emptyResult()
	readonly #pending = new Map<ChatId, Pending>()
	readonly #pnOfLid = new Map<string, string>()
	readonly #lidOfPn = new Map<string, string>()
	readonly #splitChats = new Set<number>()
	readonly #splitContacts = new Set<number>()
	readonly #start: number
	readonly me: ReadonlySet<string>

	constructor(
		readonly sql: Sql,
		readonly options: IngestOptions,
	) {
		this.#start = this.#rows()
		this.me = new Set(normalizeJids(options.me))
		for (const [lid, pn] of options.pnOfLid ?? []) this.map(lid, pn)
	}

	get now(): number {
		return this.options.receivedAt
	}

	#rows(): number {
		const { written, ftsAllowance } = this.sql.counts
		return written + ftsAllowance
	}

	/** Rows this call has written so far, as `Sql` counts them. */
	rowsSpent(): number {
		return this.#rows() - this.#start
	}

	/** Runs one item alone: its writes commit or roll back together, and a throw is counted instead of passed on. */
	item(body: () => void): void {
		this.result.events++
		this.guard(() => this.sql.transaction(body))
	}

	guard(body: () => void): void {
		try {
			body()
		} catch (err) {
			this.result.failures++
			this.result.firstFailure ??= describeError(err)
		}
	}

	skip(): void {
		this.result.skipped++
	}

	/** An update whose chat or message is not stored. */
	unmatched(): void {
		this.result.unmatchedUpdates++
	}

	/** Remembers that a LID and a phone-number JID are one person, both ways round. False for a pair that is not a LID and a phone-number JID. */
	map(lid: string, pn: string): boolean {
		const [l, p] = [jidNormalizedUser(lid), jidNormalizedUser(pn)]
		if (!isLidUser(l) || !isPnUser(p)) return false
		this.#pnOfLid.set(l, p)
		this.#lidOfPn.set(p, l)
		return true
	}

	/** The other form of a one-to-one JID, when this call knows it. */
	otherForm(jid: string): string[] {
		const other = this.#pnOfLid.get(jid) ?? this.#lidOfPn.get(jid)
		return other === undefined ? [] : [other]
	}

	/** The JIDs a message key's chat may be stored under, the likeliest first. `remoteJidAlt` counts only on an incoming one-to-one message, where it is the sender's other form; on a sent message or a broadcast it may be our own JID. */
	chatJids(key: WAMessageKey): string[] {
		const chat = jidNormalizedUser(getChatId(key)) // throws on a key with no remoteJid, which the item guard counts
		if (chatKindOf(chat) !== 'dm') return [chat]
		const alt = !key.fromMe && !isJidBroadcast(key.remoteJid as string) && key.remoteJidAlt ? [key.remoteJidAlt] : [] // getChatId refused a key with no remoteJid
		return [chat, ...alt, ...this.otherForm(chat)]
	}

	isStatus(key: WAMessageKey): boolean {
		return isJidStatusBroadcast(key.remoteJid ?? '')
	}

	/** The stored chat of these JIDs, or null. */
	find(jids: readonly string[]): ChatRow | null {
		const found = findChat(this.sql, jids)
		if (found?.split) this.#markSplit(this.#splitChats, found.row.id)
		return found?.row ?? null
	}

	/** The chat of these JIDs, created when missing. */
	ensure(jids: readonly string[]): ChatRow {
		const { row, split } = ensureChat(this.sql, jids, this.now)
		if (split) this.#markSplit(this.#splitChats, row.id)
		return row
	}

	markSplitContact(id: number): void {
		this.#markSplit(this.#splitContacts, id)
	}

	markSplitChat(id: number): void {
		this.#markSplit(this.#splitChats, id)
	}

	#markSplit(seen: Set<number>, id: number): void {
		seen.add(id)
		this.result.splitChats = this.#splitChats.size
		this.result.splitContacts = this.#splitContacts.size
	}

	/** The chat's update for this call. */
	pending(id: ChatId): Pending {
		let pending = this.#pending.get(id)
		if (!pending) this.#pending.set(id, (pending = newPending()))
		return pending
	}

	/** A chat that is gone has nothing left to update. */
	dropPending(id: ChatId): void {
		this.#pending.delete(id)
	}

	/** Raises the chat's `last_message_at`, once per call whatever the number of messages. */
	touch(id: ChatId, ms: number): void {
		const { patch } = this.pending(id)
		patch.lastMessageAt = Math.max(patch.lastMessageAt ?? 0, ms)
	}

	/** One `updateChat` per chat that changed: the moved `chats_recent` entry costs 2 rows, so this is the cost of a chat, not of a message. */
	flush(): void {
		for (const [id, { patch, set, add, atLeast }] of this.#pending) {
			this.guard(() => {
				const unreadCount = set === null && add === 0 && atLeast === 0 ? undefined : (stored: number) => Math.max(set ?? stored + add, atLeast)
				updateChat(this.sql, id, { ...patch, unreadCount }, this.now)
			})
		}
		this.#pending.clear()
	}

	/** Whether history may write one more message; says why when it may not. */
	historyOpen(): boolean {
		const { history } = this.options
		const stop: HistoryStop | null = this.result.historyStopped ?? (this.result.historyStored >= history.messages ? 'cap' : this.rowsSpent() >= history.rows ? 'budget' : null)
		this.result.historyStopped = stop
		return stop === null
	}
}
