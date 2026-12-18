import { fetchLatestWaWebVersion, makeWASocket, proto } from 'baileys'
import type { AuthenticationState, BaileysEventMap, BinaryNode, makeEventBuffer, WAPatchName, WAVersion } from 'baileys'
import { makeLibSignalRepository } from 'baileys/lib/Signal/libsignal.js' // not re-exported at the top level
import { log, loggerLine } from '../log'
import { describeError } from './errors'
import { installPbkdf2Shim } from './pbkdf2-shim'

export type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>

export const LOGGER_LINES_PER_SOCKET = 20 // a normal connection writes 1; a storm of decrypt failures writes one per message

/** What Baileys' logger wrote for one socket, and how many more the cap held back. */
export interface LoggerTally {
	written: number
	dropped: number
}

/**
 * Baileys' `warn` and `error` for one socket, each as a `dependency` line of its message text, at most `LOGGER_LINES_PER_SOCKET`; `trace`, `debug`
 * and `info` stay silent. The object a pino-style call passes first (an error, a node, a key) is never written.
 */
export function socketLogger(tally: LoggerTally): BaileysLogger {
	const write = (method: 'warn' | 'error') => (...args: unknown[]) => {
		if (tally.written >= LOGGER_LINES_PER_SOCKET) {
			tally.dropped++
			return
		}
		tally.written++
		log(loggerLine(method, args))
	}
	const logger: BaileysLogger = { level: 'warn', child: () => logger, trace() {}, debug() {}, info() {}, warn: write('warn'), error: write('error') }
	return logger
}

const { INITIAL_BOOTSTRAP, INITIAL_STATUS_V3, RECENT, PUSH_NAME, NON_BLOCKING_DATA, ON_DEMAND } = proto.Message.HistorySyncType
/**
 * Not FULL, years of history, which the registration does not ask for (`requireFullSync: false`, `Utils/validate-connection.js`). INITIAL_STATUS_V3
 * is taken though Baileys keeps only its LID mappings (`processHistoryMessage` has no case for its statuses): a refused type that is the first
 * notification after the flag sends Baileys online with no app-state sync and no counter (`Socket/chats.js` about 975-990), and nothing runs that sync later.
 */
const WANTED_HISTORY = new Set([INITIAL_BOOTSTRAP, INITIAL_STATUS_V3, RECENT, PUSH_NAME, NON_BLOCKING_DATA, ON_DEMAND])

/** Which history notifications Baileys processes. What WhatsApp sends is decided at pairing by the registration node (PLAN.md, "History on first pairing"); this only filters it. */
export const shouldSyncHistory = ({ syncType }: proto.Message.IHistorySyncNotification): boolean => syncType !== undefined && syncType !== null && WANTED_HISTORY.has(syncType)

/**
 * Baileys' signal repository with its LID mapping cache made a plain `Map`. Baileys' cache is an `LRUCache` with a 3-day `ttl` and `ttlAutopurge`,
 * and no `max`: every entry sets its own `setTimeout`, two per mapping, and workerd allows 10,000 active timeouts. An app-state contact sync of
 * about 7,900 mappings passed it: from then every `setTimeout` in the object threw `QuotaExceededError`, Baileys' "Failed to store LID-PN mapping"
 * among them (`test/lid-mapping-cache.test.ts`). The socket's `end()` clears the cache, so a socket's life, minutes, is its TTL.
 */
export const makeSignalRepository: typeof makeLibSignalRepository = (...args) => {
	const repository = makeLibSignalRepository(...args)
	Object.assign(repository.lidMapping, { mappingCache: new Map<string, string>() }) // the field is private; `get`, `set` and `clear` are all Baileys calls on it
	return repository
}

type SocketEvent = 'connection.update' | 'creds.update'

type EventBus = ReturnType<typeof makeEventBuffer>

export interface WaSocket { // the part of a Baileys socket the session drives, small enough for tests to fake
	readonly ev: { on<E extends SocketEvent>(event: E, listener: (arg: BaileysEventMap[E]) => void): void } & Pick<EventBus, 'emit' | 'process' | 'buffer' | 'flush' | 'isBuffering' | 'destroy'> // what the sync needs: Baileys' buffer, which hands `process` consolidated maps
	readonly ws: { // Baileys' frame emitter
		on(event: 'CB:ib', listener: (node: BinaryNode) => void): unknown // `CB:ib`: every `ib` stanza, whatever its first child, after Baileys' own handlers
		on(event: 'frame', listener: (frame: BinaryNode | Uint8Array) => void): unknown // every frame, before any `CB:` handler
		emit(event: `TAG:${string}`): boolean // the answer to a query, whose wait is the only `TAG:` listener
		eventNames(): (string | symbol)[]
	}
	readonly user?: { id: string } // the linked account, once the creds have one
	sendNode(node: BinaryNode): Promise<void>
	sendMessage(jid: string, content: { text: string }, options: { messageId: string }): Promise<unknown> // text only; the id is the service's, so a retry carries the id of the first try
	end(error: Error | undefined): void
	logout(): Promise<void>
	requestPairingCode(phone: string): Promise<string>
	generateMessageTag(): string
	query(node: BinaryNode, timeoutMs: number): Promise<BinaryNode | undefined> // undefined when Baileys' own wait for the answer timed out
	resyncAppState(collections: readonly WAPatchName[], isInitialSync: boolean): Promise<void> // a buffered function; it resolves with a collection parked on a missing key too
}

type CreatedSocket =
	| { ok: true; socket: WaSocket; version: WAVersion; logged: LoggerTally }
	| { ok: false; stage: 'version' | 'socket'; error: string }

/** What Baileys asks the service for: a message it sent, when a recipient could not decrypt it and asks for it again. */
export interface SocketOptions {
	getMessage?: (key: proto.IMessageKey) => Promise<proto.IMessage | undefined>
}

export type CreateSocket = (auth: AuthenticationState, signal: AbortSignal, options?: SocketOptions) => Promise<CreatedSocket> // builds no socket once signal is aborted

export function endSocket(socket: WaSocket): void {
	try {
		socket.end(undefined)
	} catch {} // already torn down
}

export const VERSION_CACHE_MS = 10 * 60_000

let cachedVersion: { version: WAVersion; fetchedAt: number } | undefined

export function forgetWaVersion(): void {
	cachedVersion = undefined
}

export async function latestWaVersion(signal: AbortSignal): Promise<{ ok: true; version: WAVersion } | { ok: false; error: string }> {
	if (cachedVersion && Date.now() - cachedVersion.fetchedAt < VERSION_CACHE_MS) return { ok: true, version: cachedVersion.version }
	const latest = await fetchLatestWaWebVersion({ signal }) // reports every failure in `error`, never throws
	if (latest.error !== undefined) return { ok: false, error: describeError(latest.error) } // Baileys' bundled fallback is never cached
	cachedVersion = { version: latest.version, fetchedAt: Date.now() }
	return { ok: true, version: latest.version }
}

export const createWaSocket: CreateSocket = async (auth, signal, options = {}) => {
	installPbkdf2Shim() // Baileys' pairing code needs PBKDF2 above Cloudflare's iteration cap
	const latest = await latestWaVersion(signal)
	if (!latest.ok) return { ok: false, stage: 'version', error: latest.error }
	const { version } = latest
	signal.throwIfAborted()
	const logged: LoggerTally = { written: 0, dropped: 0 }
	try {
		const socket = makeWASocket({
			version,
			auth,
			logger: socketLogger(logged),
			syncFullHistory: false,
			markOnlineOnConnect: false,
			shouldSyncHistoryMessage: shouldSyncHistory,
			makeSignalRepository,
			...(options.getMessage ? { getMessage: options.getMessage } : {}),
		})
		return { ok: true, socket, version, logged }
	} catch (err) {
		return { ok: false, stage: 'socket', error: describeError(err) }
	}
}
