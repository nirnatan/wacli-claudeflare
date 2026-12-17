import type { Sql } from '../db/sql'
import type { SyncTrigger } from './sync-state'

export const DEFAULT_ROWS_BUDGET = 70_000 // of the 100,000 rows a day the Free plan allows the whole account (PLAN.md, "The daily write budget")
const PAIRING_EXTRA_ROWS = 10_000 // a pairing stores the address book and the history on one day, so its first sync may pass the configured limit by this much
const PAIRING_CEILING_ROWS = 80_000 // but not past this, unless configured higher: the stop comes after a whole map, and a history chunk's chats can be thousands of rows (PLAN.md)
export const RESERVE_ROWS = 2_000 // a sync with less left does not connect: it would receive messages, send their receipts, and fail to store them
const MAX_ROWS_BUDGET = 100_000
const DAY_MS = 86_400_000
const RESET_DELAY_MS = 5 * 60_000 // the allowance resets at 00:00 UTC; the sync waits five minutes past it

export interface RowsBudget {
	readonly limit: number
	readonly fallback: boolean // the variable was set and is not a whole number from the reserve to 100,000, so the default applies
}

/** The only reader of `env.ROWS_BUDGET`. */
export function rowsBudget(env: Env): RowsBudget {
	const raw: unknown = env.ROWS_BUDGET
	const limit = typeof raw === 'string' && /^[0-9]{1,6}$/.test(raw) ? Number(raw) : NaN
	if (limit > RESERVE_ROWS && limit <= MAX_ROWS_BUDGET) return { limit, fallback: false }
	return { limit: DEFAULT_ROWS_BUDGET, fallback: raw !== undefined }
}

/** The day's rows a pairing's first sync may reach: never below the configured limit, at most `PAIRING_EXTRA_ROWS` above it, and not above `PAIRING_CEILING_ROWS` unless the limit is. */
export const pairingLimit = ({ limit }: RowsBudget): number => Math.max(limit, Math.min(limit + PAIRING_EXTRA_ROWS, PAIRING_CEILING_ROWS))

/** The day's rows a run may reach. */
export const limitOf = (budget: RowsBudget, trigger: SyncTrigger): number => (trigger === 'pairing' ? pairingLimit(budget) : budget.limit)

export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10)

const midnightAfter = (now: number): number => (Math.floor(now / DAY_MS) + 1) * DAY_MS

/** When the allowance resets, as an HTTP `Retry-After` in seconds: rounded up, never negative. */
export const secondsToReset = (now: number): number => Math.max(0, Math.ceil((midnightAfter(now) - now) / 1_000))

/** When a sync stopped by the budget tries again. */
export const nextAttemptAfterBudget = (now: number): number => midnightAfter(now) + RESET_DELAY_MS

const rowsOf = (sql: Sql): number => {
	const { written, ftsAllowance } = sql.counts
	return written + ftsAllowance
}

/**
 * The day's rows written, as `Sql` counts them. It charges the difference since the last mark, so every row the object wrote between two
 * checks counts, not only the ones a sync wrote: pairing, the Signal keys and `sync_state` itself.
 */
export class BudgetMeter {
	readonly #sql: Sql
	#day: string
	#rows: number
	#marked: number
	#saved: number

	constructor(sql: Sql, stored: { day: string | null; rows: number }, now: number) {
		this.#sql = sql
		this.#day = stored.day ?? utcDay(now)
		this.#rows = stored.rows
		this.#marked = rowsOf(sql)
		this.#saved = stored.rows
	}

	/** Adds what was written since the last call to the day it was written on. A new UTC day starts at 0. */
	charge(now: number): { day: string; rows: number } {
		const total = rowsOf(this.#sql)
		const today = utcDay(now)
		if (today !== this.#day) {
			this.#day = today
			this.#rows = 0
			this.#saved = 0
		}
		this.#rows += total - this.#marked
		this.#marked = total
		return { day: this.#day, rows: this.#rows }
	}

	/** Every row `Sql` has counted in this object's life: a run's rows are the difference across it. */
	get written(): number {
		return rowsOf(this.#sql)
	}

	/** Rows charged since the stored figure was last written, which a run cut now would lose. */
	unsaved(): number {
		return this.#rows - this.#saved
	}

	saved(): void {
		this.#saved = this.#rows
	}
}
