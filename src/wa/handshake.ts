import makeWASocket, { fetchLatestWaWebVersion, initAuthCreds } from 'baileys'
import type { SignalDataTypeMap, SignalKeyStore } from 'baileys'

export type HandshakeResult =
	| { ok: true; waVersion: [number, number, number]; ms: number }
	| { ok: false; stage: 'version' | 'socket' | 'closed' | 'timeout'; error: string; ms: number }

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

function memoryKeyStore(): SignalKeyStore {
	const store = new Map<string, unknown>()
	return {
		get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
			const found: Record<string, SignalDataTypeMap[T]> = {}
			for (const id of ids) {
				const value = store.get(`${type}:${id}`)
				// The map only ever holds values this store wrote under the same type key.
				if (value !== undefined) found[id] = value as SignalDataTypeMap[T]
			}
			return found
		},
		set(data) {
			for (const [type, entries] of Object.entries(data)) {
				for (const [id, value] of Object.entries(entries ?? {})) {
					if (value) store.set(`${type}:${id}`, value)
					else store.delete(`${type}:${id}`)
				}
			}
		},
	}
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export async function probeHandshake(timeoutMs: number): Promise<HandshakeResult> {
	const startedAt = Date.now()
	const fail = (stage: 'version' | 'socket' | 'closed' | 'timeout', error: string): HandshakeResult => ({
		ok: false,
		stage,
		error,
		ms: Date.now() - startedAt,
	})

	let version: [number, number, number]
	try {
		const latest = await fetchLatestWaWebVersion({})
		if (latest.error !== undefined) return fail('version', describe(latest.error))
		version = latest.version
	} catch (err) {
		return fail('version', describe(err))
	}

	let socket: ReturnType<typeof makeWASocket>
	try {
		socket = makeWASocket({
			version,
			auth: { creds: initAuthCreds(), keys: memoryKeyStore() },
			logger: silentLogger,
			syncFullHistory: false,
			markOnlineOnConnect: false,
		})
	} catch (err) {
		return fail('socket', describe(err))
	}

	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await new Promise<HandshakeResult>((resolve) => {
			timer = setTimeout(() => resolve(fail('timeout', `no pairing ref within ${timeoutMs} ms`)), timeoutMs)
			socket.ev.on('connection.update', (update) => {
				if (update.qr) resolve({ ok: true, waVersion: version, ms: Date.now() - startedAt })
				else if (update.connection === 'close') {
					resolve(fail('closed', describe(update.lastDisconnect?.error ?? 'connection closed')))
				}
			})
		})
	} finally {
		clearTimeout(timer)
		try {
			socket.end(undefined)
		} catch {
			// socket already torn down
		}
	}
}
