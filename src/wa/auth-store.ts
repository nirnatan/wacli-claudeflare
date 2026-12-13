import { BufferJSON, proto } from 'baileys'
import type { AuthenticationCreds, SignalDataTypeMap, SignalKeyStore } from 'baileys'
import { decodeState, encodeState, UNPAIRED } from './session-state'
import type { SessionState } from './session-state'

const serialize = (value: unknown): string => JSON.stringify(value, BufferJSON.replacer)
const deserialize = (text: string): unknown => JSON.parse(text, BufferJSON.reviver)

const text = (row: Record<string, SqlStorageValue> | undefined, column: string): string | null => {
	const value = row?.[column]
	return typeof value === 'string' ? value : null
}

export type WipeReason = 'not_linked' | 'unlink_requested' | 'unlink_confirmed' | 'forced'

export class AuthStore {
	readonly keys: SignalKeyStore
	readonly #storage: DurableObjectStorage

	constructor(storage: DurableObjectStorage) {
		this.#storage = storage
		const { sql } = storage
		sql.exec(
			'CREATE TABLE IF NOT EXISTS auth_creds (id INTEGER PRIMARY KEY CHECK (id = 1), creds TEXT NOT NULL, updated_at INTEGER NOT NULL)',
		)
		sql.exec(
			'CREATE TABLE IF NOT EXISTS signal_keys (type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (type, id)) WITHOUT ROWID',
		)
		sql.exec(
			'CREATE TABLE IF NOT EXISTS session_meta (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, detail TEXT, updated_at INTEGER NOT NULL)',
		)
		this.keys = {
			get: (type, ids) => this.#getKeys(type, ids),
			set: (data) => {
				this.#storage.transactionSync(() => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries ?? {})) {
							if (value === null || value === undefined) {
								sql.exec('DELETE FROM signal_keys WHERE type = ? AND id = ?', type, id)
							} else {
								sql.exec('INSERT OR REPLACE INTO signal_keys (type, id, value) VALUES (?, ?, ?)', type, id, serialize(value))
							}
						}
					}
				})
			},
		}
	}

	loadCreds(): AuthenticationCreds | null {
		const creds = text(this.#storage.sql.exec('SELECT creds FROM auth_creds WHERE id = 1').toArray()[0], 'creds')
		// The row only ever holds a value saveCreds serialised from AuthenticationCreds.
		return creds === null ? null : (deserialize(creds) as AuthenticationCreds)
	}

	saveCreds(creds: AuthenticationCreds): void {
		this.#storage.sql.exec(
			'INSERT OR REPLACE INTO auth_creds (id, creds, updated_at) VALUES (1, ?, ?)',
			serialize(creds),
			Date.now(),
		)
	}

	loadState(): SessionState {
		const row = this.#storage.sql.exec('SELECT state, detail FROM session_meta WHERE id = 1').toArray()[0]
		const state = text(row, 'state')
		return state === null ? UNPAIRED : decodeState({ state, detail: text(row, 'detail') })
	}

	saveState(state: SessionState): void {
		const { state: kind, detail } = encodeState(state)
		this.#storage.sql.exec(
			'INSERT OR REPLACE INTO session_meta (id, state, detail, updated_at) VALUES (1, ?, ?, ?)',
			kind,
			detail,
			Date.now(),
		)
	}

	reset(next: SessionState, reason: WipeReason): void {
		this.#storage.transactionSync(() => {
			if (reason === 'not_linked' && this.loadCreds()?.account) throw new Error('refusing to delete the creds of a linked device')
			this.#storage.sql.exec('DELETE FROM auth_creds')
			this.#storage.sql.exec('DELETE FROM signal_keys')
			this.saveState(next)
		})
	}

	// One bound id per statement keeps every query far under the 100-parameter limit.
	#getKeys<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): { [id: string]: SignalDataTypeMap[T] } {
		const found: { [id: string]: SignalDataTypeMap[T] } = {}
		for (const id of ids) {
			const row = this.#storage.sql.exec('SELECT value FROM signal_keys WHERE type = ? AND id = ?', type, id).toArray()[0]
			const stored = text(row, 'value')
			if (stored === null) continue
			const value = deserialize(stored)
			// The row only ever holds a value keys.set serialised under this same type.
			found[id] = (type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value as object) : value) as SignalDataTypeMap[T]
		}
		return found
	}
}
