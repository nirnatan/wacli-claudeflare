import { initAuthCreds } from 'baileys'
import type { SignalDataTypeMap, SignalKeyStore } from 'baileys'
import { describeError } from './errors'
import { createWaSocket } from './socket-options'
import type { WaVersion } from './socket-options'

export type HandshakeResult =
	| { ok: true; waVersion: WaVersion; ms: number }
	| { ok: false; stage: 'version' | 'socket' | 'closed' | 'timeout'; error: string; ms: number }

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

export async function probeHandshake(timeoutMs: number): Promise<HandshakeResult> {
	const startedAt = Date.now()
	const fail = (stage: 'version' | 'socket' | 'closed' | 'timeout', error: string): HandshakeResult => ({
		ok: false,
		stage,
		error,
		ms: Date.now() - startedAt,
	})

	const created = await createWaSocket({ creds: initAuthCreds(), keys: memoryKeyStore() }, new AbortController().signal)
	if (!created.ok) return fail(created.stage, created.error)
	const { socket, version } = created

	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await new Promise<HandshakeResult>((resolve) => {
			timer = setTimeout(() => resolve(fail('timeout', `no pairing ref within ${timeoutMs} ms`)), timeoutMs)
			socket.ev.on('connection.update', (update) => {
				if (update.qr) resolve({ ok: true, waVersion: version, ms: Date.now() - startedAt })
				else if (update.connection === 'close') {
					resolve(fail('closed', describeError(update.lastDisconnect?.error ?? 'connection closed')))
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
