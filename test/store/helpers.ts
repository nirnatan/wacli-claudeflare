import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import type { RowCounts } from '../../src/db/sql'
import { ensureStoreSchema } from '../../src/store/schema'

/** Runs the body inside a fresh account object with the store's tables in place and every statement counted. */
export const withStore = <T>(body: (sql: Sql, storage: DurableObjectStorage) => T | Promise<T>): Promise<T> =>
	runInDurableObject(env.ACCOUNT.getByName(`store-${crypto.randomUUID()}`), (_instance, state) => {
		const sql = new Sql(state.storage)
		ensureStoreSchema(sql)
		return body(sql, state.storage)
	})

/** The rows a body reads and writes, as the cursors count them, without the FTS5 allowance. */
export const rowsOf = <T>(sql: Sql, body: () => T): { value: T; read: number; written: number; allowance: number } => {
	const before: RowCounts = sql.counts
	const value = body()
	const after = sql.counts
	return { value, read: after.read - before.read, written: after.written - before.written, allowance: after.ftsAllowance - before.ftsAllowance }
}
