import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { StoreDb } from '../../src/store/db'
import { ORACLE_NOW_SECONDS, type TableDump, toBase64 } from './normalize'

type MasterRow = { type: string; name: string; tbl_name: string; sql: string | null }

const master = (storage: DurableObjectStorage): MasterRow[] => storage.sql.exec<MasterRow>('SELECT type, name, tbl_name, sql FROM sqlite_master').toArray()

const foreignTables = new WeakMap<DurableObjectStorage, ReadonlySet<string>>() // what the Account object created before the store's schema ran

/** Runs `fn` against the store of a fresh Account object, with the clock pinned. */
export async function withStore<T>(fn: (db: StoreDb, storage: DurableObjectStorage) => T | Promise<T>): Promise<T> {
	const stub = env.ACCOUNT.get(env.ACCOUNT.idFromName(`store-test-${crypto.randomUUID()}`))
	return runInDurableObject(stub, (_instance, state) => {
		foreignTables.set(state.storage, new Set(master(state.storage).map((m) => m.tbl_name)))
		return fn(new StoreDb(state.storage, () => new Date(ORACLE_NOW_SECONDS * 1000)), state.storage)
	})
}

/** sqlite_master without the objects that belong to other parts of the Account object, such as the session tables. */
export const storeMaster = (storage: DurableObjectStorage): MasterRow[] => master(storage).filter((m) => !foreignTables.get(storage)?.has(m.tbl_name))

const plain = (row: Record<string, SqlStorageValue>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof ArrayBuffer ? toBase64(new Uint8Array(v)) : v]))

/** Mirrors the oracle's dump: every table but sqlite_* and the FTS shadow tables, rows ordered by the first two columns. */
export function dumpTables(storage: DurableObjectStorage): TableDump {
	const names = storeMaster(storage)
		.filter((m) => m.type === 'table' && !m.name.startsWith('sqlite_') && !m.name.startsWith('messages_fts_'))
		.map((m) => m.name)
		.sort()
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
