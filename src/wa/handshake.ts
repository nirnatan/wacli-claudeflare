import { initAuthCreds } from 'baileys'
import type { SignalDataTypeMap, SignalKeyStore, WAVersion } from 'baileys'
import { withTimeout } from './connection'
import { describeError } from './errors'
import { createWaSocket, endSocket } from './socket-options'
import type { CreateSocket } from './socket-options'

export type HandshakeResult =
	| { ok: true; waVersion: WAVersion; ms: number }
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

export async function probeHandshake(timeoutMs: number, createSocket: CreateSocket = createWaSocket): Promise<HandshakeResult> {
	const startedAt = Date.now()
	const fail = (stage: 'version' | 'socket' | 'closed' | 'timeout', error: string): HandshakeResult => ({
		ok: false,
		stage,
		error,
		ms: Date.now() - startedAt,
	})

	const created = await createSocket({ creds: initAuthCreds(), keys: memoryKeyStore() }, new AbortController().signal)
	if (!created.ok) return fail(created.stage, created.error)
	const { socket, version } = created

	const outcome = new Promise<HandshakeResult>((resolve) => {
		socket.ev.on('connection.update', (update) => {
			if (update.qr) resolve({ ok: true, waVersion: version, ms: Date.now() - startedAt })
			else if (update.connection === 'close') {
				resolve(fail('closed', describeError(update.lastDisconnect?.error ?? 'connection closed')))
			}
		})
	})
	try {
		return (await withTimeout(outcome, timeoutMs, undefined)) ?? fail('timeout', `no pairing ref within ${timeoutMs} ms`)
	} finally {
		endSocket(socket)
	}
}
