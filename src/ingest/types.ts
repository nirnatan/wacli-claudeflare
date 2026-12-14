import type { BaileysEventMap } from 'baileys'

/** The map `ev.process` hands over, exactly as Baileys 7.0.0-rc14 types it: any of its events, in no order. */
export type IngestEvents = Partial<BaileysEventMap>

export interface IngestOptions {
	/** The time the map was received, in ms: the time of any message with none, and the base of the cap on a time in the future. */
	receivedAt: number
	/** The account's own JIDs, phone number and LID, so that a read receipt from our own device is told from another member's. */
	me: readonly string[]
	/** LIDs mapped to phone-number JIDs, resolved before the transaction opens: the store is synchronous and `getPNForLID` is not. See `resolveLids`. */
	pnOfLid?: ReadonlyMap<string, string>
	/** What a history set may still write: messages (the cap, minus what earlier calls wrote) and rows (the half of the day's budget, minus what it used). */
	history: { messages: number; rows: number }
	/** Which messages keep their encoded payload in `raw`: every one (the default), only those with media, or none. */
	raw?: 'all' | 'media' | 'none'
}

/** Why a history set stopped writing messages: the message cap, or the row budget. */
export type HistoryStop = 'cap' | 'budget'

/** What one call did. Counters, never row data: the sync adds them into its result and its log line. */
export interface IngestResult {
	/** Items handled across every stored event: one per message, chat, contact, update and so on. */
	events: number
	/** New message rows, history included. A message already stored is not counted. */
	messagesStored: number
	/** The part of `messagesStored` that came from a history set, which the sync subtracts from the history cap. */
	historyStored: number
	/** History messages left unwritten because of `historyStopped`. */
	historySkipped: number
	historyStopped: HistoryStop | null
	/** Items that are not rows by design: a status update, a protocol or reaction message (Baileys emits each again as its own event), a contact with no name. */
	skipped: number
	/** An edit, revoke, status, reaction, receipt or delete naming a message or chat that is not stored, in a form no step finds. PLAN.md, "Where it fails". */
	unmatchedUpdates: number
	/** A chat update, group update or participant change for a chat that is not stored. It is dropped, not created. */
	unknownChats: number
	/** Chats, and contacts, that the JIDs of this call matched as two rows. Each row is counted once. */
	splitChats: number
	splitContacts: number
	/** Items that threw and were skipped, with the first message, so one malformed event costs only itself. */
	failures: number
	firstFailure: string | null
	/** The newest time among the messages stored, in ms, or null when none was. */
	newestMessageAt: number | null
	/** Rows written by this call as `Sql` counts them: the cursors' rows plus the FTS5 allowance. */
	rowsWritten: number
}
