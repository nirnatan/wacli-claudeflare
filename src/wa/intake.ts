import { proto } from 'baileys'
import type { AuthenticationCreds, BaileysEventMap } from 'baileys'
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

/** Every event Baileys 7.0.0-rc14 can hand `ev.process`, as a record so a name Baileys adds or drops fails to compile. A map key outside it counts as `other`. */
const MAP_EVENT_NAMES: Record<keyof BaileysEventMap, true> = {
	'connection.update': true,
	'creds.update': true,
	'messaging-history.set': true,
	'messaging-history.status': true,
	'chats.upsert': true,
	'chats.update': true,
	'lid-mapping.update': true,
	'chats.delete': true,
	'presence.update': true,
	'contacts.upsert': true,
	'contacts.update': true,
	'messages.delete': true,
	'messages.update': true,
	'messages.media-update': true,
	'messages.upsert': true,
	'messages.reaction': true,
	'message-receipt.update': true,
	'groups.upsert': true,
	'groups.update': true,
	'group-participants.update': true,
	'group.join-request': true,
	'group.member-tag.update': true,
	'blocklist.set': true,
	'blocklist.update': true,
	'labels.edit': true,
	'labels.association': true,
	'newsletter.reaction': true,
	'newsletter.view': true,
	'newsletter-participants.update': true,
	'newsletter-settings.update': true,
	'message-capping.update': true,
	'chats.lock': true,
	'settings.update': true,
	call: true,
}

export type MapEventName = keyof BaileysEventMap | 'other'

const mapEventName = (key: string): MapEventName => (Object.hasOwn(MAP_EVENT_NAMES, key) ? (key as keyof BaileysEventMap) : 'other')

/** What decided when a run stopped, for its `sync` line: the signals `activityAt` is made of, and what the maps carried. Read before the final flush. */
export interface DrainReport {
	flagMs: number | null // from the socket's open to `receivedPendingNotifications`; null when it never arrived
	maps: number // maps `ev.process` handed to ingest
	lastMapMs: number | null // how long before the read the last map arrived; null with none
	lastBufferingMs: number | null // how long before the read a tick last saw Baileys buffering; null when none did
	buffering: boolean // what `ev.isBuffering()` read
	mapEvents: Partial<Record<MapEventName, number>> // how many maps carried each event
}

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

const since = (now: number, at: number | null): number | null => (at === null ? null : now - at)

/**
 * Everything one socket needs so that what it receives is stored: the tap, and a handler that writes each map `ev.process` hands over. A connection
 * that receives without one acknowledges messages to WhatsApp and then drops them. The handler is synchronous, so a `flush()` returns after ingest
 * has committed the map it released: that is what makes ending a socket right after one safe.
 */
export class Intake implements SocketHooks {
	totals = EMPTY_COUNTERS
	openAt: number | null = null
	flagAt: number | null = null
	mapAt: number | null = null
	bufferingAt: number | null = null // the last tick that found Baileys buffering
	readonly #createdAt = Date.now()
	readonly #socket: WaSocket
	readonly #onChange: () => void
	#maps = 0
	readonly #mapEvents: Partial<Record<MapEventName, number>> = {}

	/** The tap goes in first: it must see every event, and an event can arrive as soon as the socket exists. */
	constructor(socket: WaSocket, creds: AuthenticationCreds, sql: Sql, onChange: () => void) {
		const emitted = tapEmitted(socket.ev)
		this.#socket = socket
		this.#onChange = onChange
		socket.ev.process((map) => { // Baileys' `end()` removes it when it destroys the buffer, so what it emits while it closes is stored
			const result = ingest(sql, map, {
				receivedAt: Date.now(),
				me: [creds.me?.id, creds.me?.lid].filter((jid): jid is string => typeof jid === 'string'),
				emitted,
				history: { messages: 0, rows: 0 }, // history is off until PR 7b; a set that arrives anyway writes nothing
			})
			this.totals = { ...addIngest(this.totals, result), undecrypted: this.totals.undecrypted + countUndecrypted(map) }
			this.#count(map)
			this.mapAt = Date.now()
			onChange()
		})
	}

	/** The open, the last map, the last tick that saw Baileys buffering, or the flag: whichever is latest. */
	get activityAt(): number {
		return Math.max(this.#createdAt, ...[this.openAt, this.mapAt, this.bufferingAt, this.flagAt].filter((at) => at !== null))
	}

	/**
	 * Writes what Baileys holds, whose receipts are already sent. Returns whether it was buffering. It never buffers again: a buffer of its own would
	 * read as Baileys' on the next tick, and nothing but the flag, which may never come, would close it.
	 */
	writeHeld(): boolean {
		const { ev } = this.#socket
		if (!ev.isBuffering()) return false
		this.bufferingAt = Date.now()
		ev.flush()
		return true
	}

	open(): void {
		this.openAt = Date.now()
	}

	flag(): void {
		this.flagAt = Date.now()
		this.#onChange()
	}

	/** Releases what Baileys' buffer holds into ingest, and returns once it has been written. */
	beforeEnd(): void {
		this.#socket.ev.flush()
	}

	drain(now: number): DrainReport {
		return {
			flagMs: this.flagAt === null || this.openAt === null ? null : this.flagAt - this.openAt,
			maps: this.#maps,
			lastMapMs: since(now, this.mapAt),
			lastBufferingMs: since(now, this.bufferingAt),
			buffering: this.#socket.ev.isBuffering(),
			mapEvents: { ...this.#mapEvents },
		}
	}

	#count(map: IngestEvents): void {
		this.#maps++
		for (const key of Object.keys(map)) {
			const name = mapEventName(key)
			this.#mapEvents[name] = (this.#mapEvents[name] ?? 0) + 1
		}
	}
}
