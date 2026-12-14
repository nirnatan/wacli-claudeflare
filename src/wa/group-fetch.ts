import type { Sql } from '../db/sql'
import { hasIncompleteGroup } from '../store/chats'

/** When a run asks WhatsApp for the groups the account is in, and how long it waits. After PR 7b, drop the daily ask if `sync` lines show it changing no rows. */
export const GROUP_QUERY = {
	everyMs: 24 * 3_600_000, // a rename or a new member that WhatsApp did not queue reaches the store at the latest this late
	retryMs: 6 * 3_600_000, // the wait after an attempt that got no answer, or after an answer that left a group without a name or details
	holdMs: 10_000, // how long a run stays open for the answer; the run's deadline bounds the query itself
} as const

/** Why a run asked: no attempt yet; the last a day old; the last got no answer; the last answer left a group incomplete, which is asked once more and then daily. */
export type GroupFetchWhy = 'first' | 'stale' | 'unanswered' | 'incomplete'

type Retry = Extract<GroupFetchWhy, 'unanswered' | 'incomplete'>

/**
 * How the query ended. `failed` is a refusal or a send that failed, whatever its code; `timeout` is Baileys' own at the run's deadline; `cut` is a
 * run that ended with it still in flight; `late` is a query never sent, because the flag came with less than `holdMs` left before the deadline.
 */
export type GroupFetchResult = 'ok' | 'failed' | 'timeout' | 'cut' | 'late'

export type AskedResult = Exclude<GroupFetchResult, 'late'>

/** What a run says about its group query on the `sync` line and in its result: closed fields, no group, name or member. */
export interface GroupFetchReport {
	why: GroupFetchWhy
	result: GroupFetchResult
	count?: number // groups WhatsApp listed; present when `result` is `ok`
	ms: number
}

/** The last attempt: one row, in the account's database beside `sync_state`, written once for each attempt whatever its result. */
export class GroupFetchStore {
	readonly #sql: Sql

	constructor(sql: Sql) {
		this.#sql = sql
		sql.run("CREATE TABLE IF NOT EXISTS group_query (id INTEGER PRIMARY KEY CHECK (id = 1), asked_at INTEGER NOT NULL, retry TEXT CHECK (retry IN ('unanswered', 'incomplete')))")
	}

	last(): { askedAt: number; retry: Retry | null } | null {
		return this.#sql.all<{ askedAt: number; retry: Retry | null }>('SELECT asked_at AS askedAt, retry FROM group_query WHERE id = 1')[0] ?? null // the CHECK holds `retry` to Retry
	}

	/** Whether this run should ask, and why: one row read. */
	due(now: number): GroupFetchWhy | null {
		const last = this.last()
		if (last === null) return 'first'
		const age = now - last.askedAt
		if (age >= GROUP_QUERY.everyMs) return 'stale'
		return age >= GROUP_QUERY.retryMs ? last.retry : null
	}

	/** One row for an attempt. After an answer it reads the chats once: a group still incomplete is asked about once more, unless this answer was that ask. */
	record(askedAt: number, { why, result }: { why: GroupFetchWhy; result: AskedResult }): void {
		const retry: Retry | null = result !== 'ok' ? 'unanswered' : why !== 'incomplete' && hasIncompleteGroup(this.#sql) ? 'incomplete' : null
		this.#sql.run('INSERT INTO group_query (id, asked_at, retry) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET asked_at = excluded.asked_at, retry = excluded.retry', askedAt, retry)
	}
}
