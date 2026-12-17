import { ALL_WA_PATCH_NAMES, DisconnectReason, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, getHistoryMsg, proto } from 'baileys'
import type { BaileysEventMap, BinaryNode, MessageUpsertType } from 'baileys'
import { extractGroupMetadata } from 'baileys/lib/Socket/groups.js' // not re-exported at the top level
import * as v from 'valibot'
import type { Sql } from '../db/sql'
import { ingest } from '../ingest/ingest'
import { addIngest, emptyResult } from '../ingest/types'
import type { IngestEvents, IngestResult } from '../ingest/types'
import type { ServiceCreds } from './app-state'
import { judgeChatState } from './app-state-chats'
import type { ChatState } from './app-state-chats'
import { storedAppStateComplete } from './auth-store'
import { tapEmitted } from './emitted'
import { OfflineCatchUp } from './offline-queue'
import type { OfflineReport } from './offline-queue'
import type { SocketContext, SocketHooks } from './connection'
import { shouldSyncHistory } from './socket-options'
import type { LoggerTally, WaSocket } from './socket-options'

/** What the maps of one socket added up to: ingest's counters, and the messages Baileys could not decrypt. */
export type SyncCounters = IngestResult & {
	undecrypted: number // messages that arrived as a CIPHERTEXT stub: Baileys asks the sender to send them again
	rowsRead: number // every row the object read while the run was open, set by the runner at its end
}

export const EMPTY_COUNTERS: SyncCounters = { ...emptyResult(), undecrypted: 0, rowsRead: 0 }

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

/** The `ib` children Baileys 7.0.0-rc14 handles (`Socket/socket.js`, `Socket/chats.js`). Anything else counts as `other`. */
const IB_TAGS = ['offline_preview', 'offline', 'dirty', 'edge_routing', 'downgrade_webclient'] as const

export type IbTag = (typeof IB_TAGS)[number] | 'other'

const ibTag = (tag: string): IbTag => IB_TAGS.find((known) => known === tag) ?? 'other'

const COUNTED_ATTRS: ReadonlySet<IbTag> = new Set(['offline_preview', 'offline'])
const ATTR_NAME = /^[a-z_]{1,32}$/ // no digit, no `@`: a JID or a phone number cannot be a key

/** The attributes of a stanza that read as numbers: counts and times. Anything else, a JID included, is dropped. */
const numericAttrs = (attrs: BinaryNode['attrs']): Record<string, number> =>
	Object.fromEntries(
		Object.entries(attrs)
			.filter(([name, value]) => ATTR_NAME.test(name) && value.trim() !== '' && Number.isFinite(Number(value)))
			.slice(0, 8)
			.map(([name, value]) => [name, Number(value)]),
	)

/** The `ib` stanzas that carried one child tag. */
export interface IbSeen {
	count: number
	firstMs: number // the first one, from the socket's open; negative when it came before
	notFirst: number // stanzas that carried it after another child: Baileys dispatches `CB:ib,,<tag>` on the first child only, so its handler never ran for these
	attrs?: Record<string, number> // `offline_preview` and `offline` only: the first one's numeric attributes
}

/** What decided when a run stopped, for its `sync` line: the signals `activityAt` is made of, and what the maps carried. Read before the final flush. */
export interface DrainReport {
	flagMs: number | null // from the socket's open to `receivedPendingNotifications`; null when it never arrived
	maps: number // maps `ev.process` handed to ingest
	lastMapMs: number | null // how long before the read the last map arrived; null with none
	lastBufferingMs: number | null // how long before the read a tick last saw Baileys buffering; null when none did
	buffering: boolean // what `ev.isBuffering()` read
	mapEvents: Partial<Record<MapEventName, number>> // how many maps carried each event
	upserts: Partial<Record<MessageUpsertType | 'other', number>> // `messages.upsert` maps by type: `append` for a stanza WhatsApp marked offline, `notify` for a live one
	ib: Partial<Record<IbTag, IbSeen>> // the `ib` stanzas WhatsApp sent, by child tag; the flag comes only from an `offline` child that leads its stanza
	offline: OfflineReport // the offline stanzas received against `ib.offline_preview.attrs.count`, and the batches the service asked for
	logger: LoggerTally // `dependency` lines Baileys' logger wrote for this socket, and how many the cap held back
	history: HistoryReport
}

/** The history this socket received. Times from the open, null when not seen. */
export interface HistoryReport {
	recentMs: number | null // RECENT's `complete` or `paused`
	counterMs: number | null // the `creds.update` that set `accountSyncCounter`
	chunks: number // history notifications Baileys processes: our own, of a type `shouldSyncHistory` takes
	sets: number // `messaging-history.set` events
	pendingMs: number | null // the notification whose set had not come when the run stopped: the run held for it, up to `historyHoldMs`
}

/** The initial app-state sync a socket's creds owe: the runs that may still call it. */
export interface AppStateDebt {
	triesLeft: number
}

/** What ingest may still write of a history set, given how many history messages this socket has stored: the cap, and the share of the day's rows history may use. */
export type HistoryAllowance = (stored: number) => { messages: number; rows: number }

type IbRecord = Omit<IbSeen, 'firstMs'> & { firstAt: number }

const { CIPHERTEXT } = proto.WebMessageInfo.StubType
const { RECENT } = proto.HistorySync.HistorySyncType
const RECENT_NOTIFICATION = proto.Message.HistorySyncType.RECENT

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

const timedOut = (err: unknown): boolean => v.is(v.object({ output: v.object({ statusCode: v.literal(DisconnectReason.timedOut) }) }), err) // Baileys' `query` rejects so when its own timer wins

/** `groupFetchAllParticipating`'s IQ (`Socket/groups.js` about 23-58), which asks and changes nothing. */
const participatingQuery = (id: string): BinaryNode => ({
	tag: 'iq',
	attrs: { id, to: '@g.us', xmlns: 'w:g2', type: 'get' },
	content: [{ tag: 'participating', attrs: {}, content: [{ tag: 'participants', attrs: {} }, { tag: 'description', attrs: {} }] }],
})

const upsertType = (map: IngestEvents): MessageUpsertType | 'other' | undefined => {
	const type = map['messages.upsert']?.type // Baileys' consolidated maps are plain objects
	return type === undefined || type === 'append' || type === 'notify' ? type : 'other'
}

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
	recentEndAt: number | null = null // `messaging-history.status` for RECENT, `complete` or `paused`
	counterAt: number | null = null // the `creds.update` that set `accountSyncCounter`: Baileys' app-state sync after the history is done
	historyPendingAt: number | null = null // a history notification Baileys acknowledged and is downloading: its `messaging-history.set` has not been emitted
	readonly #createdAt = Date.now()
	readonly #socket: WaSocket
	readonly #onChange: () => void
	readonly #logged: LoggerTally
	#maps = 0
	readonly #mapEvents: Partial<Record<MapEventName, number>> = {}
	readonly #upserts: Partial<Record<MessageUpsertType | 'other', number>> = {}
	readonly #ib: Partial<Record<IbTag, IbRecord>> = {}
	readonly #offline: OfflineCatchUp
	#chunks = 0
	#sets = 0
	readonly appStateDebt: AppStateDebt | null // what the creds owed of the initial app-state sync when this socket was built
	readonly #creds: ServiceCreds
	readonly #saveCreds: () => void
	readonly #sql: Sql
	readonly #chatState: ChatState | null // only a socket that owes the initial app-state sync gets the chat updates it carries
	#ownRecent = false // a RECENT notification of our own has been emitted
	#lastUpsertRecent = false // the last `messages.upsert` emitted carried one

	/** The tap goes in first: it must see every event, and an event can arrive as soon as the socket exists. */
	constructor(socket: WaSocket, { creds, saveCreds, logged }: Pick<SocketContext, 'creds' | 'saveCreds' | 'logged'>, sql: Sql, onChange: () => void, history: HistoryAllowance) {
		const emitted = tapEmitted(socket.ev, (event, data) => this.#seeHistory(event, data))
		this.#socket = socket
		const write = (events: IngestEvents, undecrypted = 0): void => {
			const result = ingest(sql, events, {
				receivedAt: Date.now(),
				me: [creds.me?.id, creds.me?.lid].filter((jid): jid is string => typeof jid === 'string'),
				emitted,
				history: history(this.totals.historyStored), // held per socket: a history set arrives in partial maps, each of which would otherwise get the whole cap
			})
			this.totals = { ...addIngest(this.totals, result), undecrypted: this.totals.undecrypted + undecrypted, rowsRead: 0 }
		}
		this.appStateDebt = creds.appStateOwed === undefined ? null : { triesLeft: creds.appStateOwed }
		this.#chatState = this.appStateDebt && judgeChatState(socket.ev, sql, (updates) => write({ 'chats.update': updates }))
		this.#creds = creds
		this.#saveCreds = saveCreds
		this.#sql = sql
		this.#onChange = onChange
		this.#logged = logged
		socket.ws.on('CB:ib', (node) => this.#seeIb(node))
		this.#offline = new OfflineCatchUp((node) => socket.sendNode(node))
		socket.ws.on('frame', (frame) => this.#offline.see(frame))
		socket.ws.on('CB:status', (node) => { // rc14 registers no `CB:status`, so a status update WhatsApp sends as a `<status>` stanza is never acknowledged; upstream (WhiskeySockets/Baileys#2958) routes it as a message
			try {
				socket.ws.emit('CB:message', node)
			} catch {} // runs inside Baileys' frame decoder
		})
		socket.ev.process((map) => {
			write(map, countUndecrypted(map))
			this.#chatState?.settle() // a held update whose chat this map stored is written now, before anything later for that chat, so a cut after this map loses none of it
			this.#count(map)
			this.mapAt = Date.now()
			onChange()
		})
		const destroy = socket.ev.destroy.bind(socket.ev)
		socket.ev.destroy = () => { // Baileys' `end()` awaits the WebSocket close and then destroys this buffer: what it buffered meanwhile has had its receipt sent
			try {
				this.beforeEnd()
			} catch {} // a throw here would reject `end()` before the buffer is destroyed
			destroy()
			for (const tag of socket.ws.eventNames().map(String)) if (tag.startsWith('TAG:')) socket.ws.emit(tag as `TAG:${string}`) // Baileys' `end()` removes the close listeners first, so every query in flight (the group query, an app-state sync) would wait out its timer, up to 60 s; an empty answer ends each
		}
	}

	/** The open, the last map, the last tick that saw Baileys buffering, the last offline stanza or batch request, or the flag: whichever is latest. */
	get activityAt(): number {
		return Math.max(this.#createdAt, ...[this.openAt, this.mapAt, this.bufferingAt, this.#offline.lastAt, this.flagAt].filter((at) => at !== null))
	}

	/** Asks WhatsApp for the next batch of the offline queue once the last one has arrived, until the queue ends: Baileys asks for the first only. */
	continueQueue(now: number): void {
		this.#offline.continue(now)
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

	/** The first sync waits for RECENT's end and for the app-state sync (or Baileys' 20 s timeout, which sets the counter too). The chunk in flight is a hold of every run. */
	get historyComplete(): boolean {
		return this.recentEndAt !== null && this.counterAt !== null
	}

	/** The phone has shared the key app-state patches are encrypted with (`Utils/process-message.js` about 285-292). Without it every collection is parked. */
	get appStateKeys(): boolean {
		return Boolean(this.#creds.myAppStateKeyId)
	}

	/**
	 * Baileys' initial app-state sync, the call its `Syncing` state makes after a first history chunk (`Socket/chats.js` about 993-1004), made
	 * directly: that state is entered only from the flag with the counter at 0, so a cut first sync never gets it back. Spends a try, saved before the
	 * call so a run cut by a deploy still spends it. It sends `w:sync:app:state` queries that carry collection names and versions and no patch.
	 */
	resyncAppState(debt: AppStateDebt): Promise<void> {
		debt.triesLeft--
		this.#creds.appStateOwed = debt.triesLeft
		this.#saveCreds()
		return this.#socket.resyncAppState(ALL_WA_PATCH_NAMES, true)
	}

	/** Called at the end of a run that started owing the sync: clears the debt once the store holds every collection, or when the tries are spent. */
	settleAppState(debt: AppStateDebt): boolean {
		const synced = storedAppStateComplete(this.#sql)
		if (synced || debt.triesLeft === 0) {
			delete this.#creds.appStateOwed
			this.#saveCreds()
		}
		return synced
	}

	open(): void {
		this.openAt = Date.now()
	}

	/**
	 * Asks WhatsApp for every group the account is in and emits the answer as `groups.update`, which the handler above stores (or Baileys' buffer
	 * holds for the next tick). Returns how many groups it listed, or null with no answer in `timeoutMs`. Not `groupFetchAllParticipating`: that takes
	 * no timeout, so Baileys' 60 s outlive the run, and it turns a timeout into an empty list of groups.
	 */
	async fetchGroups(timeoutMs: number): Promise<number | null> {
		const id = this.#socket.generateMessageTag()
		let answer: BinaryNode | undefined
		try {
			answer = await this.#socket.query(participatingQuery(id), timeoutMs)
		} catch (err) {
			if (!timedOut(err)) throw err
		} finally {
			if (answer === undefined) this.#socket.ws.emit(`TAG:${id}`) // a send that rejects leaves Baileys' wait for this id registered with its timer
		}
		if (answer === undefined) return null
		const groups = getBinaryNodeChildren(getBinaryNodeChild(answer, 'groups'), 'group').map((group) => extractGroupMetadata({ tag: 'result', attrs: {}, content: [group] }))
		this.#socket.ev.emit('groups.update', groups)
		return groups.length
	}

	flag(): void {
		this.flagAt = Date.now()
		this.#onChange()
	}

	/** Releases what Baileys' buffer holds into ingest, then app state's chat updates whose chat no map stored, and returns once both have been written. */
	beforeEnd(): void {
		this.#socket.ev.flush()
		this.#chatState?.release()
	}

	drain(now: number): DrainReport {
		return {
			flagMs: this.flagAt === null || this.openAt === null ? null : this.flagAt - this.openAt,
			maps: this.#maps,
			lastMapMs: since(now, this.mapAt),
			lastBufferingMs: since(now, this.bufferingAt),
			buffering: this.#socket.ev.isBuffering(),
			mapEvents: { ...this.#mapEvents },
			upserts: { ...this.#upserts },
			ib: Object.fromEntries(Object.entries(this.#ib).map(([tag, { firstAt, ...seen }]) => [tag, { ...seen, firstMs: firstAt - (this.openAt ?? this.#createdAt) }])),
			offline: this.#offline.report(),
			logger: { ...this.#logged },
			history: { recentMs: this.#fromOpen(this.recentEndAt), counterMs: this.#fromOpen(this.counterAt), chunks: this.#chunks, sets: this.#sets, pendingMs: this.#fromOpen(this.historyPendingAt) },
		}
	}

	/** Runs inside Baileys' frame decoder, so it must never throw: a throw there would stop the decoder before the frames that follow in that chunk. */
	#seeIb(node: BinaryNode): void {
		try {
			const children = getAllBinaryNodeChildren(node)
			for (const [position, child] of (children.length > 0 ? children : [{ tag: '', attrs: {} }]).entries()) {
				const tag = ibTag(child.tag)
				const seen = this.#ib[tag] ?? { count: 0, firstAt: Date.now(), notFirst: 0, ...(COUNTED_ATTRS.has(tag) ? { attrs: numericAttrs(child.attrs) } : {}) }
				this.#ib[tag] = { ...seen, count: seen.count + 1, notFirst: seen.notFirst + (position > 0 ? 1 : 0) }
			}
		} catch {} // what it cannot read it leaves uncounted
	}

	#fromOpen(at: number | null): number | null {
		return at === null ? null : at - (this.openAt ?? this.#createdAt)
	}

	/**
	 * Read as Baileys emits, because the buffer reorders: `upsertMessage` emits a notification, then RECENT's `complete` when its progress is 100, and
	 * the chunk's set only after downloading it (`Socket/chats.js` about 917-1024, `Utils/process-message.js` about 262-275). Its receipt went out
	 * before, so from the notification to the set the chunk is acknowledged and unstored. `handleMessage` holds `messageMutex` around it, so the next
	 * set emitted is that notification's; a chunk whose download fails emits none, and the next notification replaces it. `processMessage` drops a
	 * notification that is not our own, so it emits no set, and Baileys still emits RECENT's `complete` for it: only our own count.
	 */
	#seeHistory(event: keyof BaileysEventMap, data: unknown): void {
		if (event === 'messages.upsert') {
			const own = (data as BaileysEventMap[typeof event]).messages.flatMap((m) => {
				const notification = m.key.fromMe ? getHistoryMsg(m.message ?? {}) : undefined
				return notification && shouldSyncHistory(notification) ? [notification] : []
			})
			this.#lastUpsertRecent = own.some((h) => h.syncType === RECENT_NOTIFICATION)
			this.#ownRecent ||= this.#lastUpsertRecent
			this.#chunks += own.length
			if (own.length > 0) this.historyPendingAt = Date.now()
		} else if (event === 'messaging-history.set') {
			this.#sets++
			this.historyPendingAt = null
		} else if (event === 'messaging-history.status') {
			const { syncType, status } = data as BaileysEventMap[typeof event]
			if (syncType === RECENT && (status === 'complete' ? this.#lastUpsertRecent : this.#ownRecent)) this.recentEndAt ??= Date.now() // `complete` follows its notification at once; `paused` is a timer's
		} else if (event === 'creds.update' && ((data as BaileysEventMap[typeof event]).accountSyncCounter ?? 0) > 0) this.counterAt ??= Date.now()
	}

	#count(map: IngestEvents): void {
		this.#maps++
		const type = upsertType(map)
		if (type) this.#upserts[type] = (this.#upserts[type] ?? 0) + 1
		for (const key of Object.keys(map)) {
			const name = mapEventName(key)
			this.#mapEvents[name] = (this.#mapEvents[name] ?? 0) + 1
		}
	}
}
