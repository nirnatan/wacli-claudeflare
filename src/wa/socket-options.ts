import makeWASocket, { fetchLatestWaWebVersion } from 'baileys'
import type { AuthenticationState, BaileysEventMap } from 'baileys'
import { describeError } from './errors'

export type WaVersion = [number, number, number]

type BaileysLogger = NonNullable<Parameters<typeof makeWASocket>[0]['logger']>

const silentLogger: BaileysLogger = {
	level: 'silent',
	child: () => silentLogger,
	trace() {},
	debug() {},
	info() {},
	warn() {},
	error() {},
}

type SocketEvent = 'connection.update' | 'creds.update'

/** The part of a Baileys socket this project drives, so tests can supply a fake. */
export interface WaSocket {
	readonly ev: { on<E extends SocketEvent>(event: E, listener: (arg: BaileysEventMap[E]) => void): void }
	end(error: Error | undefined): void
	logout(): Promise<void>
	requestPairingCode(phone: string): Promise<string>
}

export type CreatedSocket =
	| { ok: true; socket: WaSocket; version: WaVersion }
	| { ok: false; stage: 'version' | 'socket'; error: string }

export type CreateSocket = (auth: AuthenticationState) => Promise<CreatedSocket>

export const createWaSocket: CreateSocket = async (auth) => {
	let version: WaVersion
	try {
		const latest = await fetchLatestWaWebVersion({})
		if (latest.error !== undefined) return { ok: false, stage: 'version', error: describeError(latest.error) }
		version = latest.version
	} catch (err) {
		return { ok: false, stage: 'version', error: describeError(err) }
	}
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
