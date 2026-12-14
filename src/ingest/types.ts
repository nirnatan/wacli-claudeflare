import type { BaileysEventMap } from 'baileys'
import type { EmittedMessages } from '../wa/emitted'

/** The map `ev.process` hands over, exactly as Baileys 7.0.0-rc14 types it: any of its events, in no order. */
export type IngestEvents = Partial<BaileysEventMap>

export interface IngestOptions {
	receivedAt: number // ms: the time of any message with none, and the base of the cap on a time in the future
	me: readonly string[] // our own JIDs, phone number and LID, so a read receipt from our own device is told from another member's
	emitted: EmittedMessages // from `tapEmitted` on the socket: each message's own time and edit time, and whether it came live
	history: { messages: number; rows: number } // what a history set may still write: the cap minus what earlier calls wrote, and the half of the day's budget minus what it used
}

export type HistoryStop = 'cap' | 'budget'

/** What one call did. Counters, never row data: the sync adds them into its result and its log line. */
export interface IngestResult {
	events: number // items handled: one per message, chat, contact, update and so on
	messagesStored: number // new message rows, history included
	historyStored: number // the part of `messagesStored` that came from a history set under its cap
	historySkipped: number // history messages left unwritten after `historyStopped`
	historyStopped: HistoryStop | null
	skipped: number // items that are not rows by design: a status update, a protocol or reaction message, a contact with no name
	unmatchedUpdates: number // an edit, revoke, status, reaction, receipt or delete naming a message or chat that is not stored
	unknownChats: number // a chat update, group update or participant change for a chat that is not stored; dropped, not created
	splitChats: number // chats, and contacts, whose JIDs matched two rows in this call, each row counted once
	splitContacts: number
	failures: number // items that threw and were rolled back, with the first message
	firstFailure: string | null
	newestMessageAt: number | null // ms, among the messages stored
	rowsWritten: number // as `Sql` counts them: the cursors' rows plus the FTS5 allowance
}
