import type { Sql } from '../db/sql'
import { hasIncompleteGroup } from '../store/chats'

export const GROUP_FETCH_EVERY_MS = 24 * 3_600_000 // a rename or a new member that WhatsApp did not queue reaches the store at the latest this late
export const GROUP_FETCH_RETRY_MS = 6 * 3_600_000 // a group that stays unnamed, such as one the account has left, must not ask on every run

/** Why a run asked: no answer yet, the last one a day old, or a group chat without a name or details. */
export type GroupFetchWhy = 'first' | 'stale' | 'unnamed'

/** How the query ended. `cut` is a run that ended with it still in flight. */
export type GroupFetchResult = 'ok' | 'failed' | 'timeout' | 'cut'

/** What a run says about its group query on the `sync` line and in its result: closed fields, no group, name or member. */
export interface GroupFetchReport {
	why: GroupFetchWhy
	result: GroupFetchResult
	count?: number // groups WhatsApp listed; present when `result` is `ok`
	ms: number
}

/** When the last query was answered: one row, in the account's database beside `sync_state`, written only by an answer and never by a run that did not ask. */
export class GroupFetchStore {
	readonly #sql: Sql

	constructor(sql: Sql) {
		this.#sql = sql
		sql.run('CREATE TABLE IF NOT EXISTS group_fetch (id INTEGER PRIMARY KEY CHECK (id = 1), fetched_at INTEGER NOT NULL)')
	}

	lastAt(): number | null {
		const at = this.#sql.all<{ at: number }>('SELECT fetched_at AS at FROM group_fetch WHERE id = 1')[0]?.at
		return typeof at === 'number' ? at : null
	}

	record(at: number): void {
		this.#sql.run('INSERT OR REPLACE INTO group_fetch (id, fetched_at) VALUES (1, ?)', at)
	}

	/** Whether this run should ask, and why. One row read, and the scan of the chats only when the last answer is old enough for it to matter. */
	due(now: number): GroupFetchWhy | null {
		const last = this.lastAt()
		if (last === null) return 'first'
		const age = now - last
		if (age < GROUP_FETCH_RETRY_MS) return null
		if (age >= GROUP_FETCH_EVERY_MS) return 'stale'
		return hasIncompleteGroup(this.#sql) ? 'unnamed' : null
	}
}
