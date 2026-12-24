import type { Sql } from '../db/sql'

export const DEFAULT_INTERVAL_MINUTES = 15
export const MAX_INTERVAL_MINUTES = 1_440 // a day

const isMinutes = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_INTERVAL_MINUTES

export interface SyncInterval {
	readonly ms: number
	readonly fallback: boolean // the variable was set and is not a whole number from 1 to 1440, so the default applies; the sync line says so
}

/** The only reader of `env.SYNC_INTERVAL_MINUTES`. Anything but a whole number of minutes from 1 to 1440 is the default, so a typo cannot stop the schedule. */
export function syncInterval(env: Env): SyncInterval {
	const raw: unknown = env.SYNC_INTERVAL_MINUTES
	const minutes = typeof raw === 'string' && /^[0-9]{1,4}$/.test(raw) ? Number(raw) : NaN
	if (isMinutes(minutes)) return { ms: minutes * 60_000, fallback: false }
	return { ms: DEFAULT_INTERVAL_MINUTES * 60_000, fallback: raw !== undefined }
}

/** The owner's interval, one row in the account's database, set from the account page. No row means the deploy setting. Memory holds the answer, so the schedule reads no row. */
export class SyncIntervalStore implements SyncInterval {
	readonly #sql: Sql
	readonly #deploy: SyncInterval
	#chosen: number | null

	constructor(sql: Sql, deploy: SyncInterval) {
		this.#sql = sql
		this.#deploy = deploy
		sql.run(`CREATE TABLE IF NOT EXISTS sync_settings (id INTEGER PRIMARY KEY CHECK (id = 1), interval_minutes INTEGER NOT NULL CHECK (interval_minutes BETWEEN 1 AND ${MAX_INTERVAL_MINUTES}), changed_at INTEGER NOT NULL)`)
		const stored = sql.all<{ interval_minutes: number }>('SELECT interval_minutes FROM sync_settings WHERE id = 1')[0]?.interval_minutes
		this.#chosen = isMinutes(stored) ? stored : null // a damaged value cannot stop the schedule
	}

	get chosenMinutes(): number | null {
		return this.#chosen
	}

	get defaultMinutes(): number {
		return this.#deploy.ms / 60_000
	}

	get ms(): number {
		return this.#chosen === null ? this.#deploy.ms : this.#chosen * 60_000
	}

	get fallback(): boolean {
		return this.#chosen === null && this.#deploy.fallback
	}

	/** `null` returns to the deploy setting. At most one row written, and none when the choice is already in force. */
	set(minutes: number | null, now: number): void {
		if (this.#chosen === minutes) return
		if (minutes === null) this.#sql.run('DELETE FROM sync_settings WHERE id = 1')
		else this.#sql.run('INSERT INTO sync_settings (id, interval_minutes, changed_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET interval_minutes = excluded.interval_minutes, changed_at = excluded.changed_at', minutes, now)
		this.#chosen = minutes
	}
}
