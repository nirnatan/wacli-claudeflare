import { getChatId, isJidBroadcast, isLidUser, isPnUser, jidNormalizedUser } from 'baileys'
import type { WAMessageKey } from 'baileys'
import type { Sql } from '../db/sql'
import { chatKindOf, ensureChat, findChat, normalizeJids, updateChat } from '../store/chats'
import type { ChatId, ChatPatch, ChatRow } from '../store/types'
import { storedOtherForm } from '../wa/auth-store'
import { describeError } from '../wa/errors'
import type { HistoryStop, IngestOptions, IngestResult } from './types'

/** What one chat is to change when the call ends: written once, however many items touched it. */
export interface Pending {
	row: ChatRow // as the first item that touched it read it; nothing else writes the chat's unread count during a call
	patch: Omit<ChatPatch, 'unreadCount'>
	set: number | null // an absolute count (a history chat), which wins over the additions: the same map written again must give the same count
	add: number // new incoming messages stored, minus reads from another device
	atLeast: number // 1 after a chat marked unread
}

export type ChatChange = (pending: Pending) => void

/** What an item did. Only `Run.item` turns it into counters, and only after the item's savepoint committed. */
export type Outcome = 'done' | 'stored' | 'skipped' | 'unmatched' | 'unknownChat'

const COUNTER = { skipped: 'skipped', unmatched: 'unmatchedUpdates', unknownChat: 'unknownChats' } as const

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

/** One item's view of the call. It reads what earlier items committed; what it changes waits here until its own savepoint commits. */
export class Item {
	readonly changes: [ChatRow, ChatChange][] = []
	readonly splitChats = new Set<number>()
	readonly splitContacts = new Set<number>()
	storedAt = 0 // ms, of the message this item stored

	constructor(
		readonly run: Run,
		readonly history: boolean,
	) {}

	get sql(): Sql {
		return this.run.sql
	}

	get now(): number {
		return this.run.options.receivedAt
	}

	find(jids: readonly string[]): ChatRow | null {
		const found = findChat(this.sql, jids)
		if (found?.split) this.splitChats.add(found.row.id)
		return found?.row ?? null
	}

	/** The chat of these JIDs, created when missing. */
	ensure(jids: readonly string[]): ChatRow {
		const { row, split } = ensureChat(this.sql, jids, this.now)
		if (split) this.splitChats.add(row.id)
		return row
	}

	change(row: ChatRow, change: ChatChange): void {
		this.changes.push([row, change])
	}

	/** Raises the chat's `last_message_at`, once per call whatever the number of messages. */
	touch(row: ChatRow, ms: number): void {
		this.change(row, ({ patch }) => {
			patch.lastMessageAt = Math.max(patch.lastMessageAt ?? 0, ms)
		})
	}
}

/** The state of one `ingest` call: the counters, the LID mappings it learned, and each chat's pending update. */
export class Run {
	readonly result = emptyResult()
	readonly me: ReadonlySet<string>
	readonly #pending = new Map<ChatId, Pending>()
	readonly #forms = new Map<string, string | null>() // a JID to its other form, from the map or from the mappings Baileys stored
	readonly #splitChats = new Set<number>() // rows, so a chat that many items name is counted once
	readonly #splitContacts = new Set<number>()
	readonly #start: number

	constructor(
		readonly sql: Sql,
		readonly options: IngestOptions,
	) {
		this.#start = this.#rows()
		this.me = new Set(normalizeJids(options.me))
	}

	#rows(): number {
		const { written, ftsAllowance } = this.sql.counts
		return written + ftsAllowance
	}

	rowsSpent(): number {
		return this.#rows() - this.#start
	}

	/** Runs `body` and counts a throw instead of passing it on. */
	guard(body: () => void): void {
		try {
			body()
		} catch (err) {
			this.result.failures++
			this.result.firstFailure ??= describeError(err)
		}
	}

	/** Runs one item alone in a savepoint. Its outcome, its splits and its chat changes count only when the savepoint commits. */
	item(body: (item: Item) => Outcome, history = false): void {
		this.result.events++
		this.guard(() => {
			const item = new Item(this, history)
			const outcome = this.sql.transaction(() => body(item))
			this.#commit(item, outcome)
		})
	}

	#commit(item: Item, outcome: Outcome): void {
		const { result } = this
		if (outcome === 'stored') {
			result.messagesStored++
			if (item.history) result.historyStored++
			result.newestMessageAt = Math.max(result.newestMessageAt ?? 0, item.storedAt)
		} else if (outcome !== 'done') result[COUNTER[outcome]]++
		for (const id of item.splitChats) this.#splitChats.add(id)
		for (const id of item.splitContacts) this.#splitContacts.add(id)
		for (const [row, change] of item.changes) change(this.#pendingOf(row))
	}

	/** The chat's update as the items committed so far left it, if any touched it. */
	committed(row: ChatRow): Pending | undefined {
		return this.#pending.get(row.id)
	}

	#pendingOf(row: ChatRow): Pending {
		let pending = this.#pending.get(row.id)
		if (!pending) this.#pending.set(row.id, (pending = { row, patch: {}, set: null, add: 0, atLeast: 0 }))
		return pending
	}

	/** Remembers that a LID and a phone-number JID are one person. False for a pair that is not a LID and a phone-number JID. */
	learn(lid: string, pn: string): boolean {
		const [l, p] = [jidNormalizedUser(lid), jidNormalizedUser(pn)]
		if (!isLidUser(l) || !isPnUser(p)) return false
		this.#forms.set(l, p)
		this.#forms.set(p, l)
		return true
	}

	/** The other form of a one-to-one JID, from this map or from the mappings Baileys stored, read once per JID. */
	otherForm(jid: string): string[] {
		if (!this.#forms.has(jid)) this.#forms.set(jid, storedOtherForm(this.sql, jid))
		const other = this.#forms.get(jid)
		return other ? [other] : []
	}

	/** The JIDs a message key's chat may be stored under, the likeliest first. `remoteJidAlt` counts only on an incoming one-to-one message, where it is the sender's other form; on a sent message or a broadcast it may be our own JID. */
	chatJids(key: WAMessageKey): string[] {
		const chat = jidNormalizedUser(getChatId(key)) // throws on a key with no remoteJid, which the item guard counts
		if (chatKindOf(chat) !== 'dm') return [chat]
		const alt = !key.fromMe && !isJidBroadcast(key.remoteJid as string) && key.remoteJidAlt ? [key.remoteJidAlt] : [] // getChatId refused a key with no remoteJid
		return [chat, ...alt, ...this.otherForm(chat)]
	}

	/** Why history may not write another message, or null while it may. */
	historyStop(): HistoryStop | null {
		const { history } = this.options
		return this.result.historyStopped ?? (this.result.historyStored >= history.messages ? 'cap' : this.rowsSpent() >= history.rows ? 'budget' : null)
	}

	/** Counts a history message left unwritten, and records why the first time. */
	skipHistory(): void {
		this.result.historyStopped = this.historyStop()
		this.result.historySkipped++
	}

	/** One `updateChat` per chat that changed: the moved `chats_recent` entry costs 2 rows, so this is the cost of a chat, not of a message. */
	flush(): void {
		for (const { row, patch, set, add, atLeast } of this.#pending.values()) {
			this.guard(() => {
				const unreadCount = set === null && add === 0 && atLeast === 0 ? undefined : Math.max(set ?? row.unreadCount + add, atLeast)
				updateChat(this.sql, row.id, { ...patch, unreadCount }, this.options.receivedAt)
			})
		}
		this.#pending.clear()
	}

	finish(): IngestResult {
		return { ...this.result, splitChats: this.#splitChats.size, splitContacts: this.#splitContacts.size, rowsWritten: this.rowsSpent() }
	}
}
