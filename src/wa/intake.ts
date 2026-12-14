import { proto } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import type { Sql } from '../db/sql'
import { ingest } from '../ingest/ingest'
import type { HistoryStop, IngestEvents } from '../ingest/types'
import { tapEmitted } from './emitted'
import type { SocketHooks } from './connection'
import type { WaSocket } from './socket-options'

/** What the maps of one connection added up to: ingest's counters, and the messages Baileys could not decrypt. */
export interface Intaken {
	maps: number
	events: number
	messagesStored: number
	historyStored: number
	historySkipped: number
	historyStopped: HistoryStop | null
	skipped: number
	unmatchedUpdates: number
	unknownChats: number
	splitChats: number
	splitContacts: number
	failures: number
	firstFailure: string | null
	newestMessageAt: number | null
	undecrypted: number // messages that arrived as a CIPHERTEXT stub: Baileys asks the sender to send them again
}

export const emptyIntaken = (): Intaken => ({
	maps: 0,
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
	undecrypted: 0,
})

const { CIPHERTEXT } = proto.WebMessageInfo.StubType

/** Messages in the map that failed to decrypt. Baileys stores each as a stub and asks the sender to retry, so this is the signal that decryption is in trouble. */
export const countUndecrypted = (map: IngestEvents): number => {
	try {
		const messages = [...(map['messages.upsert']?.messages ?? []), ...(map['messaging-history.set']?.messages ?? [])]
		return messages.filter((message) => message?.messageStubType === CIPHERTEXT).length
	} catch {
		return 0 // a malformed map is ingest's to count; this only reads
	}
}

/**
 * Everything one socket needs so that what it receives is stored: the tap, and a handler that writes each map `ev.process` hands over. A connection
 * that receives without one acknowledges messages to WhatsApp and then drops them. The handler is synchronous, so a `flush()` returns after ingest
 * has committed the map it released: that is what makes ending a socket right after one safe.
 */
export class Intake implements SocketHooks {
	readonly totals = emptyIntaken()
	flagAt: number | null = null
	activityAt = Date.now() // the last map, or the flag
	readonly #socket: WaSocket
	readonly #emitted: Map<string, unknown> // the tap's notes, kept to clear them when the socket ends
	readonly #onChange: () => void
	#stop: () => void

	/** The tap goes in first: it must see every event, and an event can arrive as soon as the socket exists. */
	constructor(socket: WaSocket, creds: AuthenticationCreds, sql: Sql, onChange: () => void) {
		const emitted = tapEmitted(socket.ev)
		this.#socket = socket
		this.#onChange = onChange
		this.#emitted = emitted as Map<string, unknown> // `tapEmitted` hands out the map it fills, typed read-only
		this.#stop = socket.ev.process((map) => {
			const result = ingest(sql, map, {
				receivedAt: Date.now(),
				me: [creds.me?.id, creds.me?.lid].filter((jid): jid is string => typeof jid === 'string'),
				emitted,
				history: { messages: 0, rows: 0 }, // history is off until PR 7b; a set that arrives anyway writes nothing
			})
			const t = this.totals
			t.maps++
			t.events += result.events
			t.messagesStored += result.messagesStored
			t.historyStored += result.historyStored
			t.historySkipped += result.historySkipped
			t.historyStopped ??= result.historyStopped
			t.skipped += result.skipped
			t.unmatchedUpdates += result.unmatchedUpdates
			t.unknownChats += result.unknownChats
			t.splitChats += result.splitChats
			t.splitContacts += result.splitContacts
			t.failures += result.failures
			t.firstFailure ??= result.firstFailure
			t.newestMessageAt = Math.max(t.newestMessageAt ?? 0, result.newestMessageAt ?? 0) || null
			t.undecrypted += countUndecrypted(map)
			this.activityAt = Date.now()
			onChange()
		})
	}

	/** Writes what Baileys holds, whose receipts are already sent, and buffers again so `isBuffering()` still tells a decrypt in progress. Returns whether it was buffering. */
	writeHeld(): boolean {
		const { ev } = this.#socket
		if (!ev.isBuffering()) return false
		ev.flush()
		ev.buffer()
		return true
	}

	flag(): void {
		this.flagAt = this.activityAt = Date.now()
		this.#onChange()
	}

	/** Releases what Baileys' buffer holds into ingest, and returns once it has been written. */
	beforeEnd(): void {
		this.#socket.ev.flush()
	}

	/** Drops the tap's notes and the handler: the socket is over. */
	release(): void {
		this.#stop()
		this.#emitted.clear()
	}
}
