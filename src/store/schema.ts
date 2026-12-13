import type { StoreDb } from './db'
import { SCHEMA_STATEMENTS, SEED_ROWS } from './schema.generated'

/** Creates wacli's final schema in one step. A second call finds the tables and does nothing. */
export function ensureSchema(db: StoreDb): void {
	const exists = db.queryOne("SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'", [], (r) => r.int('n'))
	if (exists !== undefined) return
	db.transaction(() => {
		for (const statement of SCHEMA_STATEMENTS) db.run(statement)
		for (const seed of SEED_ROWS) {
			// the oracle's applied_at (first binding) is its pinned test clock; a real store records the creation time
			const values = seed.sql.includes('"schema_migrations"') ? [db.nowUnix(), ...seed.values.slice(1)] : seed.values
			db.run(seed.sql, ...values)
		}
	})
}
