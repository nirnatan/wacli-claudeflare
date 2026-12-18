import type { Sql } from './db/sql'

export const SERVICE_MODES = ['read-only', 'read-send'] as const

export type ServiceMode = (typeof SERVICE_MODES)[number]

/** One row in every account's database, absent until the owner turns sending on from the pages. No row means read-only: nothing else sets the mode. Memory holds the answer, so a command reads no row. */
export class ModeStore {
	readonly #sql: Sql
	#mode: ServiceMode

	constructor(sql: Sql) {
		this.#sql = sql
		sql.run(`CREATE TABLE IF NOT EXISTS service_mode (id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN (${SERVICE_MODES.map((mode) => `'${mode}'`).join(', ')})), changed_at INTEGER NOT NULL)`)
		this.#mode = sql.all<{ mode: ServiceMode }>('SELECT mode FROM service_mode WHERE id = 1')[0]?.mode ?? 'read-only'
	}

	get mode(): ServiceMode {
		return this.#mode
	}

	/** One row written. Memory moves only after the write, so a failed write leaves the old answer. Choosing the mode already in force writes nothing. */
	set(mode: ServiceMode, now: number): void {
		if (this.#mode === mode) return
		this.#sql.run('INSERT INTO service_mode (id, mode, changed_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, changed_at = excluded.changed_at', mode, now)
		this.#mode = mode
	}
}
