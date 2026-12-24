import * as v from 'valibot'
import type { Sql } from '../db/sql'
import { nextAttemptAfterBudget } from './budget'
import type { RunStop } from './sync-run'
import { awakeAt } from './quiet-hours'
import type { QuietHours } from './quiet-hours'

/** What starts a run. `pairing` is the first sync: it takes over the connection a pairing opened, to receive the history. */
export type SyncTrigger = 'alarm' | 'command' | 'pairing'

export type SyncOutcome = 'ok' | 'partial' | 'failed' | 'cancelled' | 'skipped' | 'interrupted'

/** Why a run did not end `ok`. A `skipped` run never connected; `conflict` names a run a logout cancelled. */
export type SyncErrorCode = 'conflict' | 'upstream' | 'timeout' | 'budget' | 'revoked' | 'interrupted' | 'internal'

export interface SyncState {
	lastSuccessAt: number | null // ms; null until the first ok run
	lastAttemptAt: number | null
	lastOutcome: SyncOutcome | null
	lastError: { code: SyncErrorCode; message: string } | null
	consecutiveFailures: number
	interruptedRuns: number // never reset
	running: { since: number; trigger: SyncTrigger } | null // set while a run is in flight; one still set at startup means the run died with the old instance
	nextSyncAt: number | null // null when the account is not paired
	newestMessageAt: number | null
	budgetDay: string | null // UTC date of `budgetRows`
	budgetRows: number
}

export const INITIAL_SYNC_STATE: SyncState = {
	lastSuccessAt: null,
	lastAttemptAt: null,
	lastOutcome: null,
	lastError: null,
	consecutiveFailures: 0,
	interruptedRuns: 0,
	running: null,
	nextSyncAt: null,
	newestMessageAt: null,
	budgetDay: null,
	budgetRows: 0,
}

/** How a run ended, which is all `applyRun` needs to know. */
export type RunEnd =
	| { kind: 'stopped'; stop: RunStop; historyLost?: number } // by its own rule: the done rule, the deadline, the day's allowance spent mid-run, or its own reads past their bound; `historyLost` counts history chunks acknowledged whose set never came
	| { kind: 'failed'; code: 'upstream' | 'timeout' | 'internal'; message: string }
	| { kind: 'revoked'; message: string } // WhatsApp logged the device out
	| { kind: 'cancelled'; message: string } // a logout ended it
	| { kind: 'skipped'; message: string } // the day's budget was short, so it never connected

/** A run that was cut is recorded by the next start of the object, not by the run. */
export type RecordedEnd = RunEnd | { kind: 'interrupted' }

export interface RunFacts {
	now: number
	intervalMs: number
	quiet: QuietHours | null // no next sync falls inside them
	newestMessageAt: number | null // among the messages the run stored
	budget: { day: string; rows: number }
}

const SIX_HOURS_MS = 6 * 3_600_000

/** One interval after the first failure, then doubling, up to 6 hours (or the interval, when that is longer). */
export const backoffMs = (intervalMs: number, failures: number): number => Math.min(intervalMs * 2 ** Math.max(0, failures - 1), Math.max(SIX_HOURS_MS, intervalMs))

/** The state after a run, and so the next alarm: the table in PLAN.md, "State". */
export function applyRun(prev: SyncState, end: RecordedEnd, { now, intervalMs, quiet, newestMessageAt, budget }: RunFacts): SyncState & { lastOutcome: SyncOutcome } {
	const later = (ms: number): number => awakeAt(quiet, now + ms)
	const afterReset = (): number => awakeAt(quiet, nextAttemptAfterBudget(now))
	const base: SyncState = {
		...prev,
		lastAttemptAt: end.kind === 'interrupted' ? prev.lastAttemptAt : now,
		running: null,
		newestMessageAt: Math.max(prev.newestMessageAt ?? 0, newestMessageAt ?? 0) || null,
		budgetDay: budget.day,
		budgetRows: budget.rows,
	}
	const failedWith = (outcome: SyncOutcome, code: SyncErrorCode, message: string, failures: number): SyncState & { lastOutcome: SyncOutcome } => ({
		...base,
		lastOutcome: outcome,
		lastError: { code, message },
		consecutiveFailures: failures,
		nextSyncAt: later(backoffMs(intervalMs, failures)),
	})
	switch (end.kind) {
		case 'stopped': {
			const lost = end.historyLost ? { code: 'upstream' as const, message: `${end.historyLost} history chunk(s) WhatsApp sent never arrived, and that history is lost` } : null // a code the previous version reads
			if (end.stop === 'drained' || end.stop === 'quiet') return { ...base, lastOutcome: lost ? 'partial' : 'ok', lastError: lost, lastSuccessAt: now, consecutiveFailures: 0, nextSyncAt: later(intervalMs) } // the queue drained, so no backoff
			if (end.stop === 'deadline') return { ...base, lastOutcome: 'partial', lastError: lost, nextSyncAt: later(intervalMs) }
			if (end.stop === 'reads') return { ...base, lastOutcome: 'partial', lastError: { code: 'budget', message: `the run read more rows than a run may and stopped itself, to keep the day's read allowance${lost ? `; ${lost.message}` : ''}` }, nextSyncAt: afterReset() } // after the reset, as the write budget: a run that reads past its bound again would spend the day; `budget` is a code the previous version reads
			return { ...base, lastOutcome: 'partial', lastError: { code: 'budget', message: 'the day\'s write budget was spent during the run' }, nextSyncAt: afterReset() } // the budget's code decides the next attempt; the line still has `drain.history`
		}
		case 'failed':
			return failedWith('failed', end.code, end.message, prev.consecutiveFailures + 1)
		case 'interrupted':
			return { ...failedWith('interrupted', 'interrupted', 'the run was cut by a deploy or an eviction', prev.consecutiveFailures + 1), interruptedRuns: prev.interruptedRuns + 1 }
		case 'revoked':
			return { ...base, lastOutcome: 'failed', lastError: { code: 'revoked', message: end.message }, nextSyncAt: null }
		case 'cancelled':
			return { ...base, lastOutcome: 'cancelled', lastError: { code: 'conflict', message: end.message }, nextSyncAt: null }
		case 'skipped': {
			const nextSyncAt = afterReset()
			if (prev.lastOutcome === 'skipped' && prev.nextSyncAt === nextSyncAt) return { ...prev, lastOutcome: 'skipped' } // the same refusal again records nothing
			return { ...base, lastOutcome: 'skipped', lastError: { code: 'budget', message: end.message }, nextSyncAt }
		}
	}
}

/** When the alarm of a paired account goes off: at `next_sync_at`, but never at or before now, or a fire that cannot record itself would fire again at once, and never in the quiet hours. */
export function alarmAt(state: SyncState, now: number, intervalMs: number, quiet: QuietHours | null): number {
	const due = state.nextSyncAt ?? now + intervalMs
	return awakeAt(quiet, due > now ? due : now + backoffMs(intervalMs, state.consecutiveFailures))
}

/**
 * The next sync after the owner changed a setting. A new interval counts from now. New quiet hours keep a sync that is due sooner than that, and
 * pull one that an old window held back. A wait for the day's budget stays at its reset.
 */
export function retimeAt(state: SyncState & { nextSyncAt: number }, now: number, intervalMs: number, quiet: QuietHours | null, changed: 'interval' | 'quiet'): number {
	const fromNow = now + backoffMs(intervalMs, state.consecutiveFailures)
	const waited = changed === 'interval' ? fromNow : Math.min(state.nextSyncAt, fromNow)
	const nextSyncAt = state.lastError?.code === 'budget' ? nextAttemptAfterBudget(state.lastAttemptAt ?? now) : waited
	return alarmAt({ ...state, nextSyncAt }, now, intervalMs, quiet)
}

/** A run has started: nothing else about the state changes until it ends. */
export const startRun = (prev: SyncState, trigger: SyncTrigger, now: number): SyncState => ({ ...prev, lastAttemptAt: now, running: { since: now, trigger } })

const row = v.object({
	last_success_at: v.nullable(v.number()),
	last_attempt_at: v.nullable(v.number()),
	last_outcome: v.nullable(v.picklist(['ok', 'partial', 'failed', 'cancelled', 'skipped', 'interrupted'])),
	last_error_code: v.nullable(v.picklist(['conflict', 'upstream', 'timeout', 'budget', 'revoked', 'interrupted', 'internal'])),
	last_error_message: v.nullable(v.string()),
	consecutive_failures: v.number(),
	interrupted_runs: v.number(),
	running_since: v.nullable(v.number()),
	running_trigger: v.nullable(v.picklist(['alarm', 'command'])),
	next_sync_at: v.nullable(v.number()),
	newest_message_at: v.nullable(v.number()),
	budget_day: v.nullable(v.string()),
	budget_rows: v.number(),
})

/** The columns of `sync_state` after `id`, in order. */
const rowOf = (s: SyncState) => [
	s.lastSuccessAt,
	s.lastAttemptAt,
	s.lastOutcome,
	s.lastError?.code ?? null,
	s.lastError?.message ?? null,
	s.consecutiveFailures,
	s.interruptedRuns,
	s.running?.since ?? null,
	s.running?.trigger === 'pairing' ? 'command' : (s.running?.trigger ?? null), // the previous version refuses `pairing`, and a row it cannot read resets its schedule and the day's count
	s.nextSyncAt,
	s.newestMessageAt,
	s.budgetDay,
	s.budgetRows,
]

/** The one row of `sync_state`, in the account's database beside the auth tables. */
export class SyncStateStore {
	readonly #sql: Sql
	#saved: string | undefined // the row as last read or written

	constructor(sql: Sql) {
		this.#sql = sql
		sql.run(`CREATE TABLE IF NOT EXISTS sync_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			last_success_at INTEGER, last_attempt_at INTEGER, last_outcome TEXT, last_error_code TEXT, last_error_message TEXT,
			consecutive_failures INTEGER NOT NULL DEFAULT 0, interrupted_runs INTEGER NOT NULL DEFAULT 0,
			running_since INTEGER, running_trigger TEXT, next_sync_at INTEGER, newest_message_at INTEGER,
			budget_day TEXT, budget_rows INTEGER NOT NULL DEFAULT 0
		)`)
	}

	/** The stored state, or the initial one; a row that does not parse is the initial state too, so a damaged row cannot stop the schedule. */
	load(): SyncState {
		const parsed = v.safeParse(row, this.#sql.all('SELECT * FROM sync_state WHERE id = 1')[0])
		if (!parsed.success) return INITIAL_SYNC_STATE
		const r = parsed.output
		const state: SyncState = {
			lastSuccessAt: r.last_success_at,
			lastAttemptAt: r.last_attempt_at,
			lastOutcome: r.last_outcome,
			lastError: r.last_error_code === null ? null : { code: r.last_error_code, message: r.last_error_message ?? '' },
			consecutiveFailures: r.consecutive_failures,
			interruptedRuns: r.interrupted_runs,
			running: r.running_since === null || r.running_trigger === null ? null : { since: r.running_since, trigger: r.running_trigger },
			nextSyncAt: r.next_sync_at,
			newestMessageAt: r.newest_message_at,
			budgetDay: r.budget_day,
			budgetRows: r.budget_rows,
		}
		this.#saved = JSON.stringify(rowOf(state))
		return state
	}

	/** Writes the row, or nothing when it would not change what this store last read or wrote: a repeated refusal costs no rows. */
	save(s: SyncState): void {
		const values = rowOf(s)
		const key = JSON.stringify(values)
		if (key === this.#saved) return
		this.#sql.run(
			`INSERT OR REPLACE INTO sync_state (id, last_success_at, last_attempt_at, last_outcome, last_error_code, last_error_message, consecutive_failures,
				interrupted_runs, running_since, running_trigger, next_sync_at, newest_message_at, budget_day, budget_rows)
			VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			...values,
		)
		this.#saved = key
	}
}
