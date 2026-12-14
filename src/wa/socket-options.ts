import { fetchLatestWaWebVersion, makeWASocket } from 'baileys'
import type { AuthenticationState, BaileysEventMap, makeEventBuffer, WAVersion } from 'baileys'
import { describeError } from './errors'
import { installPbkdf2Shim } from './pbkdf2-shim'

type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>

export const silentLogger: BaileysLogger = {
	level: 'silent',
	child: () => silentLogger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
}

type SocketEvent = 'connection.update' | 'creds.update'

type EventBus = ReturnType<typeof makeEventBuffer>

export interface WaSocket { // the part of a Baileys socket the session drives, small enough for tests to fake
	readonly ev: { on<E extends SocketEvent>(event: E, listener: (arg: BaileysEventMap[E]) => void): void } & Pick<EventBus, 'emit' | 'process' | 'buffer' | 'flush' | 'isBuffering'> // what the sync needs: Baileys' buffer, which hands `process` consolidated maps
	end(error: Error | undefined): void
	logout(): Promise<void>
	requestPairingCode(phone: string): Promise<string>
}

type CreatedSocket =
	| { ok: true; socket: WaSocket; version: WAVersion }
	| { ok: false; stage: 'version' | 'socket'; error: string }

export type CreateSocket = (auth: AuthenticationState, signal: AbortSignal) => Promise<CreatedSocket> // builds no socket once signal is aborted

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

export const createWaSocket: CreateSocket = async (auth, signal) => {
	installPbkdf2Shim() // Baileys' pairing code needs PBKDF2 above Cloudflare's iteration cap
	const latest = await latestWaVersion(signal)
	if (!latest.ok) return { ok: false, stage: 'version', error: latest.error }
	const { version } = latest
	signal.throwIfAborted()
	try {
		const socket = makeWASocket({
			version,
			auth,
			logger: silentLogger,
			syncFullHistory: false,
			markOnlineOnConnect: false,
			shouldSyncHistoryMessage: () => false,
		})
		return { ok: true, socket, version }
	} catch (err) {
		return { ok: false, stage: 'socket', error: describeError(err) }
	}
}
