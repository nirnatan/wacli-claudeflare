import { proto } from 'baileys'
import type { AuthenticationCreds } from 'baileys'
import type { Sql } from '../db/sql'
import { ingest } from '../ingest/ingest'
import { addIngest, emptyResult } from '../ingest/types'
import type { IngestEvents, IngestResult } from '../ingest/types'
import { tapEmitted } from './emitted'
import type { SocketHooks } from './connection'
import type { WaSocket } from './socket-options'

/** What the maps of one socket added up to: ingest's counters, and the messages Baileys could not decrypt. */
export type SyncCounters = IngestResult & {
	undecrypted: number // messages that arrived as a CIPHERTEXT stub: Baileys asks the sender to send them again
}

export const EMPTY_COUNTERS: SyncCounters = { ...emptyResult(), undecrypted: 0 }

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
	totals = EMPTY_COUNTERS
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
			this.totals = { ...addIngest(this.totals, result), undecrypted: this.totals.undecrypted + countUndecrypted(map) }
			this.activityAt = Date.now()
			onChange()
		})
	}

	/**
	 * Writes what Baileys holds, whose receipts are already sent. Returns whether it was buffering. Before the flag it buffers again, which Baileys'
	 * own flush at the flag closes whatever the count. After the flag it does not: a `buffer()` there raises a count that no buffered function takes
	 * down again, and Baileys would buffer to the deadline.
	 */
	writeHeld(): boolean {
		const { ev } = this.#socket
		if (!ev.isBuffering()) return false
		ev.flush()
		if (this.flagAt === null) ev.buffer()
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
