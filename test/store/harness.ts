import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { StoreDb } from '../../src/store/db'

/** wacli's oracle runs on this clock (tools/fixtures/run.mjs WACLI_FIXTURE_NOW). */
export const FIXED_NOW_MS = 1767225600 * 1000

let counter = 0

/** Runs `fn` against the store of a fresh Account object, with the clock pinned. */
export async function withStore<T>(fn: (db: StoreDb, storage: DurableObjectStorage) => T | Promise<T>): Promise<T> {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`store-test-${counter++}-${crypto.randomUUID()}`))
	return runInDurableObject(stub, (_instance, state) => fn(new StoreDb(state.storage, () => new Date(FIXED_NOW_MS)), state.storage))
}

export type TableDump = Record<string, Record<string, unknown>[]>

const toBase64 = (buf: ArrayBuffer): string => {
	let s = ''
	for (const b of new Uint8Array(buf)) s += String.fromCharCode(b)
	return btoa(s)
}

const plain = (row: Record<string, SqlStorageValue>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof ArrayBuffer ? toBase64(v) : v]))

/** Mirrors the oracle's dump: every table but sqlite_* and the FTS shadow tables, rows ordered by the first two columns. */
export function dumpTables(storage: DurableObjectStorage): TableDump {
	const names = storage.sql
		.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts_%' ORDER BY name")
		.toArray()
		.map((r) => r.name)
	const out: TableDump = {}
	for (const name of names) {
		let rows: Record<string, SqlStorageValue>[]
		try {
			rows = storage.sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM "${name}" ORDER BY 1, 2`).toArray()
		} catch {
			rows = storage.sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM "${name}"`).toArray()
		}
		out[name] = rows.map(plain)
		if (name === 'retrieval_state') for (const row of out[name]) row.store_id = '<store_id>' // random per store, masked by the oracle too
	}
	return out
}
