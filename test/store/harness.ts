import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { StoreDb } from '../../src/store/db'
import { ORACLE_NOW_SECONDS, type TableDump, toBase64 } from './normalize'

/** Runs `fn` against the store of a fresh Account object, with the clock pinned. */
export async function withStore<T>(fn: (db: StoreDb, storage: DurableObjectStorage) => T | Promise<T>): Promise<T> {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`store-test-${crypto.randomUUID()}`))
	return runInDurableObject(stub, (_instance, state) => fn(new StoreDb(state.storage, () => new Date(ORACLE_NOW_SECONDS * 1000)), state.storage))
}

const plain = (row: Record<string, SqlStorageValue>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof ArrayBuffer ? toBase64(new Uint8Array(v)) : v]))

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
	}
	return out
}
