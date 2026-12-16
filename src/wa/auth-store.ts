import { ALL_WA_PATCH_NAMES, BufferJSON, isLidUser, isPnUser, jidDecode, proto } from 'baileys'
import type { AuthenticationCreds, SignalDataTypeMap, SignalKeyStore } from 'baileys'
import { inList } from '../db/sql'
import type { Sql, SqlRow } from '../db/sql'
import { decodeState, encodeState, UNPAIRED } from './session-state'
import type { SessionState } from './session-state'

const serialize = (value: unknown): string => JSON.stringify(value, BufferJSON.replacer)
const deserialize = (text: string): unknown => JSON.parse(text, BufferJSON.reviver)

const text = (row: SqlRow | undefined, column: string): string | null => {
	const value = row?.[column]
	return typeof value === 'string' ? value : null
}

/**
 * The other form of a one-to-one JID, from the mappings Baileys' `LIDMappingStore` writes through `keys`: type `lid-mapping`, the phone number's
 * user to the LID's user, and `<LID user>_reverse` back. One primary-key read, so ingest can ask inside its transaction. Null when none is stored.
 */
export const storedOtherForm = (sql: Sql, jid: string): string | null => {
	const user = jidDecode(jid)?.user
	const lid = isLidUser(jid)
	if (!user || !(lid || isPnUser(jid))) return null
	const value = text(sql.all("SELECT value FROM signal_keys WHERE type = 'lid-mapping' AND id = ?", lid ? `${user}_reverse` : user)[0], 'value')
	const other = value === null ? null : parsedOrNull(value)
	return typeof other === 'string' && other !== '' ? `${other}@${lid ? 's.whatsapp.net' : 'lid'}` : null
}

/** Whether Baileys' key store holds a synced state for every app-state collection, which `resyncAppState` writes as it restores each (`Socket/chats.js` about 488-497). A collection parked on a missing key, or given up, has none. */
export const storedAppStateComplete = (sql: Sql): boolean => {
	const list = inList('id', ALL_WA_PATCH_NAMES)
	return sql.all(`SELECT id FROM signal_keys WHERE type = 'app-state-sync-version' AND ${list.sql}`, ...list.args).length === ALL_WA_PATCH_NAMES.length
}

/** A stored value that does not parse is no value: one bad row must not fail a lookup, or every message ingest reads it for. */
function parsedOrNull(stored: string): unknown {
	try {
		return deserialize(stored)
	} catch {
		return null
	}
}

export type WipeReason = 'not_linked' | 'unlink_requested' | 'unlink_confirmed' | 'forced'

export class AuthStore {
	readonly keys: SignalKeyStore
	readonly #sql: Sql

	constructor(sql: Sql) {
		this.#sql = sql
		sql.run(
			'CREATE TABLE IF NOT EXISTS auth_creds (id INTEGER PRIMARY KEY CHECK (id = 1), creds TEXT NOT NULL, updated_at INTEGER NOT NULL)',
		)
		sql.run(
			'CREATE TABLE IF NOT EXISTS signal_keys (type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (type, id)) WITHOUT ROWID',
		)
		sql.run(
			'CREATE TABLE IF NOT EXISTS session_meta (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, detail TEXT, updated_at INTEGER NOT NULL)',
		)
		this.keys = {
			get: (type, ids) => this.#getKeys(type, ids),
			set: (data) => {
				sql.transaction(() => {
					for (const [type, entries] of Object.entries(data)) {
						for (const [id, value] of Object.entries(entries ?? {})) {
							if (value === null || value === undefined) {
								sql.run('DELETE FROM signal_keys WHERE type = ? AND id = ?', type, id)
							} else {
								sql.run('INSERT OR REPLACE INTO signal_keys (type, id, value) VALUES (?, ?, ?)', type, id, serialize(value))
							}
						}
					}
				})
			},
		}
	}

	loadCreds(): AuthenticationCreds | null {
		const creds = text(this.#sql.all('SELECT creds FROM auth_creds WHERE id = 1')[0], 'creds')
		return creds === null ? null : (deserialize(creds) as AuthenticationCreds) // only saveCreds writes this row
	}

	saveCreds(creds: AuthenticationCreds): void {
		this.#sql.run('INSERT OR REPLACE INTO auth_creds (id, creds, updated_at) VALUES (1, ?, ?)', serialize(creds), Date.now())
	}

	loadState(): SessionState {
		const row = this.#sql.all('SELECT state, detail FROM session_meta WHERE id = 1')[0]
		const state = text(row, 'state')
		return state === null ? UNPAIRED : decodeState({ state, detail: text(row, 'detail') })
	}

	saveState(state: SessionState): void {
		const { state: kind, detail } = encodeState(state)
		this.#sql.run('INSERT OR REPLACE INTO session_meta (id, state, detail, updated_at) VALUES (1, ?, ?, ?)', kind, detail, Date.now())
	}

	reset(next: SessionState, reason: WipeReason): void {
		this.#sql.transaction(() => {
			if (reason === 'not_linked' && this.loadCreds()?.account) throw new Error('refusing to delete the creds of a linked device')
			this.#sql.run('DELETE FROM auth_creds')
			this.#sql.run('DELETE FROM signal_keys')
			this.saveState(next)
		})
	}

	#getKeys<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): { [id: string]: SignalDataTypeMap[T] } {
		const found: { [id: string]: SignalDataTypeMap[T] } = {}
		const list = inList('id', ids)
		const rows = this.#sql.all<{ id: string; value: string }>(`SELECT id, value FROM signal_keys WHERE type = ? AND ${list.sql}`, type, ...list.args)
		for (const row of rows) {
			const value = deserialize(row.value) // both columns are NOT NULL TEXT
			found[row.id] = (type === 'app-state-sync-key' ? proto.Message.AppStateSyncKeyData.fromObject(value as object) : value) as SignalDataTypeMap[T] // only keys.set writes these rows, under this type
		}
		return found
	}
}
