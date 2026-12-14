import type { Sql } from '../db/sql'
import { alarmLine, log, redact, syncLine } from '../log'
import type { SyncLogged } from '../log'
import { BudgetMeter, RESERVE_ROWS, secondsToReset } from './budget'
import type { RowsBudget } from './budget'
import type { ConnectionEnded, SocketContext, SocketHooks } from './connection'
import { describeError } from './errors'
import { Intake } from './intake'
import type { Intaken } from './intake'
import type { Session } from './session'
import type { WaSocket } from './socket-options'
import { advance, judge, SYNC_TIMING } from './sync-run'
import type { RunPhase, RunStop, SyncTiming } from './sync-run'
import type { SyncInterval } from './sync-interval'
import { alarmAt, applyRun, startRun } from './sync-state'
import type { RunEnd, SyncErrorCode, SyncOutcome, SyncState, SyncStateStore, SyncTrigger } from './sync-state'

/** The counters a run adds up, in the result and on the log line. Never message text, JIDs or parameters. */
export interface SyncCounters {
	eventsReceived: number
	messagesStored: number
	historyStored: number
	historySkipped: number
	skipped: number
	unmatchedUpdates: number
	unknownChats: number
	splitChats: number
	splitContacts: number
	failures: number
	undecrypted: number // messages that came as a CIPHERTEXT stub: Baileys could not decrypt them and asked the sender to retry
	rowsWritten: number // every row the run wrote as `Sql` counts them: the store, the Signal keys Baileys wrote, and `sync_state`
}

export const EMPTY_COUNTERS: SyncCounters = {
	eventsReceived: 0,
	messagesStored: 0,
	historyStored: 0,
	historySkipped: 0,
	skipped: 0,
	unmatchedUpdates: 0,
	unknownChats: 0,
	splitChats: 0,
	splitContacts: 0,
	failures: 0,
	undecrypted: 0,
	rowsWritten: 0,
}

export interface SyncResult extends SyncCounters {
	outcome: 'ok' | 'partial'
	trigger: SyncTrigger
	joined: boolean // this caller joined a run already in flight
	startedAt: number
	durationMs: number
	ended: RunStop
	historyStopped: 'cap' | 'budget' | null
	firstFailure: string | null
	newestMessageAt: number | null
	lastSuccessAt: number | null
	nextSyncAt: number | null
}

export interface SyncFailure {
	code: 'conflict' | 'upstream' | 'timeout' | 'budget' | 'internal'
	message: string
	retryAfterSeconds?: number // for `budget`: seconds to the next 00:00 UTC
}

export type SyncReport = { ok: true; result: SyncResult } | { ok: false; failure: SyncFailure }

/** What `GET /status` reports about the schedule: the stored `sync_state`, the day's budget and the database. */
export interface SyncStatus {
	lastSuccessAt: number | null
	lastAttemptAt: number | null
	lastOutcome: SyncOutcome | null
	lastError: { code: SyncErrorCode; message: string } | null
	consecutiveFailures: number
	interruptedRuns: number
	running: { since: number; trigger: SyncTrigger } | null
	nextSyncAt: number | null
	newestMessageAt: number | null
	intervalMinutes: number
	budget: { day: string; rows: number; limit: number; left: number }
	databaseSize: number
}

/** The part of the runner a command sees. */
export interface SyncPort {
	run(trigger: SyncTrigger): Promise<SyncReport>
	status(): SyncStatus
}

export interface SyncDeps {
	account: string
	sql: Sql
	state: SyncStateStore
	session: Pick<Session, 'state' | 'openForRun' | 'concludeRun'>
	interval: SyncInterval
	budget: RowsBudget
}

interface Active {
	readonly trigger: SyncTrigger
	readonly startedAt: number
	readonly rowsStart: number
	readonly done: PromiseWithResolvers<RunEnd>
	readonly result: PromiseWithResolvers<SyncReport>
	readonly before: SyncState // the state when the run started, which a crash is recorded against
	phase: RunPhase
	intake: Intake | undefined
	timer: ReturnType<typeof setTimeout> | undefined
	ended: ConnectionEnded | undefined // how the connection ended, when it was not this run that ended it
}

const STOP_MESSAGE: Record<RunStop, string> = {
	drained: 'the queue was drained and nothing happened for the quiet time',
	deadline: 'the run hit its deadline before the queue drained',
	budget: 'the day\'s write budget was spent',
}

const NOT_PAIRED = {
	unpaired: 'the account is not paired',
	pairing: 'the account is pairing, so it cannot sync yet',
	revoked: 'the session was revoked; run auth.logout and pair again',
} as const

const SAVE_EVERY_ROWS = 1_000 // a run cut by a deploy loses at most this many rows from the day's count

const rowsOf = (sql: Sql): number => {
	const { written, ftsAllowance } = sql.counts
	return written + ftsAllowance
}

/** What the end of a connection that the run did not end means for the run. */
function externalEnd({ ending, message }: ConnectionEnded): RunEnd {
	switch (ending) {
		case 'revoked':
			return { kind: 'revoked', message }
		case 'loggedOut':
		case 'unlinkFailed':
		case 'cancelled':
			return { kind: 'cancelled', message: 'a logout ended the run' }
		case 'timeout':
			return { kind: 'failed', code: 'timeout', message }
		case 'closed':
		case 'restartRequired':
		case 'failed':
		case 'drained': // the last three are the run's own endings, which it never meets from outside
		case 'deadline':
		case 'budget':
			return { kind: 'failed', code: 'upstream', message }
	}
}

const countersOf = (totals: Intaken, rowsWritten: number): SyncCounters => ({
	eventsReceived: totals.events,
	messagesStored: totals.messagesStored,
	historyStored: totals.historyStored,
	historySkipped: totals.historySkipped,
	skipped: totals.skipped,
	unmatchedUpdates: totals.unmatchedUpdates,
	unknownChats: totals.unknownChats,
	splitChats: totals.splitChats,
	splitContacts: totals.splitContacts,
	failures: totals.failures,
	undecrypted: totals.undecrypted,
	rowsWritten,
})

/**
 * Runs the sync. One run at a time per account: a caller that arrives during a run joins it and gets its result, so there is one socket. A run
 * checks the budget, connects, waits for the done rule (`sync-run.ts`), releases what Baileys buffered into ingest, ends the socket, and records
 * `sync_state` and the next alarm. `run` never throws.
 */
export class SyncRunner implements SyncPort {
	timing: SyncTiming = SYNC_TIMING // tests shorten it
	readonly #deps: SyncDeps
	readonly #meter: BudgetMeter
	#state: SyncState // what `sync_state` holds, or would hold if a write failed: the schedule runs on this, never on a stale row
	#active: Active | undefined
	#intake: Intake | undefined // the current socket's; every socket gets one, whoever opened it
	#looking = false

	constructor(deps: SyncDeps) {
		this.#deps = deps
		this.#state = deps.state.load()
		this.#meter = new BudgetMeter(deps.sql, { day: this.#state.budgetDay, rows: this.#state.budgetRows }, Date.now())
	}

	/** Passed to the `Connection`: installs the tap and the ingest handler on each socket before anything else can happen to it. */
	attach = (socket: WaSocket, context: SocketContext): SocketHooks => {
		const intake = new Intake(socket, context.creds, this.#deps.sql, () => this.#evaluate())
		this.#intake = intake
		if (this.#active) this.#active.intake = intake // a connection that ends in the same breath as it opens must still report what it stored
		return intake
	}

	/** Called with every connection that ends. It ends the run too, unless the run ended it. */
	connectionEnded(report: ConnectionEnded): void {
		this.#intake?.release()
		this.#intake = undefined
		const run = this.#active
		if (!run || run.phase === 'ending') return
		run.ended = report
		if (run.phase !== 'connecting') this.#end(run, externalEnd(report))
	}

	run(trigger: SyncTrigger): Promise<SyncReport> {
		const running = this.#active
		if (running) return running.result.promise.then((report) => (report.ok ? { ok: true, result: { ...report.result, joined: true } } : report))
		const { kind } = this.#deps.session.state
		if (kind !== 'paired') return Promise.resolve(this.#refuse(trigger, NOT_PAIRED[kind]))
		const now = Date.now()
		const run: Active = {
			trigger,
			startedAt: now,
			rowsStart: rowsOf(this.#deps.sql),
			done: Promise.withResolvers(),
			result: Promise.withResolvers(),
			before: this.#state,
			phase: 'connecting',
			intake: undefined,
			timer: undefined,
			ended: undefined,
		}
		this.#active = run
		void this.#execute(run).then(run.result.resolve)
		return run.result.promise
	}

	status(): SyncStatus {
		const state = this.#state
		const { day, rows } = this.#meter.charge(Date.now())
		const { limit } = this.#deps.budget
		return {
			lastSuccessAt: state.lastSuccessAt,
			lastAttemptAt: state.lastAttemptAt,
			lastOutcome: state.lastOutcome,
			lastError: state.lastError,
			consecutiveFailures: state.consecutiveFailures,
			interruptedRuns: state.interruptedRuns,
			running: state.running,
			nextSyncAt: state.nextSyncAt,
			newestMessageAt: state.newestMessageAt,
			intervalMinutes: this.#deps.interval.ms / 60_000,
			budget: { day, rows, limit, left: Math.max(0, limit - rows) },
			databaseSize: this.#deps.sql.databaseSize,
		}
	}

	/** At startup, a `running_since` still set means the run died with the old instance: a deploy or an eviction. Records it. The next alarm follows from `ensureScheduled`. */
	recover(): void {
		const { running } = this.#state
		if (!running) return
		const now = Date.now()
		const next = applyRun(this.#state, { kind: 'interrupted' }, { now, intervalMs: this.#deps.interval.ms, newestMessageAt: null, budget: this.#meter.charge(now) })
		this.#keep(next)
		log(syncLine(this.#deps.account, this.#line({ trigger: running.trigger, run: 'interrupted', durationMs: now - running.since, state: next })))
	}

	/**
	 * Makes the alarm match the state: a paired account has one at `next_sync_at`, never at or before now, and any other account none. Idempotent,
	 * and it writes only when the alarm differs. It never throws: a failure is an `alarm` line and `false`. A run in flight sets the next alarm itself when it ends.
	 */
	async ensureScheduled(): Promise<boolean> {
		if (this.#active) return true
		const startedAt = Date.now()
		try {
			const { sql, session, interval } = this.#deps
			const alarm = await sql.getAlarm()
			const state = this.#state // read after the await, so a run that started meanwhile keeps its record
			if (session.state.kind !== 'paired') {
				if (alarm !== null) await sql.deleteAlarm()
				if (state.nextSyncAt !== null) this.#keep({ ...state, nextSyncAt: null })
				return true
			}
			const due = alarmAt(state, Date.now(), interval.ms)
			if (alarm !== due) await sql.setAlarm(due)
			if (due !== state.nextSyncAt) this.#keep({ ...state, nextSyncAt: due })
			return true
		} catch (err) {
			log(alarmLine(this.#deps.account, { step: 'schedule', durationMs: Date.now() - startedAt, error: { code: 'internal', message: describeError(err) } }))
			return false
		}
	}

	/** When the state says the next alarm is due. */
	nextSyncAt(): number | null {
		return this.#state.nextSyncAt
	}

	/** Records the state. Memory moves first, so a write that fails (a full database) still moves the schedule on. */
	#write(next: SyncState): void {
		this.#state = next
		this.#deps.state.save(next)
		this.#meter.saved()
	}

	#keep(next: SyncState): void {
		try {
			this.#write(next)
		} catch {} // memory holds it, and the next run's own write reports the database
	}

	#line({ trigger, run, durationMs, state, counters = EMPTY_COUNTERS, ended, firstFailure }: { trigger: SyncTrigger; run: SyncOutcome; durationMs: number; state: SyncState; counters?: SyncCounters; ended?: RunStop; firstFailure?: string | null }): SyncLogged {
		const { budget, interval } = this.#deps
		return {
			trigger,
			run,
			durationMs,
			...(ended ? { ended } : {}),
			error: state.lastError ?? undefined,
			...(firstFailure ? { firstFailure } : {}),
			counters,
			consecutiveFailures: state.consecutiveFailures,
			budgetRows: state.budgetRows,
			budgetLimit: budget.limit,
			...(budget.fallback ? { budgetFallback: true as const } : {}),
			...(interval.fallback ? { intervalFallback: true as const } : {}),
		}
	}

	/** An account that is not paired: the run never starts, and only its line records it, so a caller that retries costs no rows. */
	#refuse(trigger: SyncTrigger, message: string): SyncReport {
		const state = this.#state
		log(syncLine(this.#deps.account, this.#line({ trigger, run: 'skipped', durationMs: 0, state: { ...state, lastError: { code: 'conflict', message } } })))
		return { ok: false, failure: { code: 'conflict', message } }
	}

	async #execute(run: Active): Promise<SyncReport> {
		try {
			const end = await this.#drive(run)
			return await this.#finish(run, end)
		} catch (err) {
			return this.#crashed(run, err)
		}
	}

	async #drive(run: Active): Promise<RunEnd> {
		const { session, budget } = this.#deps
		const { rows } = this.#meter.charge(run.startedAt)
		const left = budget.limit - rows
		if (left < RESERVE_ROWS) return { kind: 'skipped', message: `${Math.max(0, left)} of today's ${budget.limit} budget rows are left, under the reserve of ${RESERVE_ROWS}` }

		this.#write(startRun(this.#state, run.trigger, run.startedAt))
		const opened = await session.openForRun(run.trigger)
		if (!opened) return run.ended ? externalEnd(run.ended) : { kind: 'failed', code: 'upstream', message: 'could not connect' }
		run.intake ??= this.#intake // a connection that was already open has its intake from before the run
		if (run.ended) return externalEnd(run.ended) // it closed between opening and this line
		run.phase = advance(run.phase, 'opened')
		this.#evaluate()
		return run.done.promise
	}

	/** Looks at the signals and either ends the run or sets the one timer that looks again. Called on every map, on the flag, and by that timer. */
	#evaluate(): void {
		const run = this.#active
		if (!run || this.#looking) return // a socket nobody is syncing on still stores what it receives; a map that a look writes is seen by that look
		this.#looking = true
		try {
			this.#look(run)
		} catch (err) {
			const message = describeError(err) // a timer that threw would leave the socket open and the object billed
			this.#end(run, { kind: 'failed', code: 'internal', message }, { ending: 'failed', message })
		} finally {
			this.#looking = false
		}
	}

	#look(run: Active): void {
		const intake = run.intake
		if (!intake || run.phase === 'ending' || run.phase === 'connecting') return
		clearTimeout(run.timer)
		run.timer = undefined
		const now = Date.now()
		if (intake.flagAt !== null) run.phase = advance(run.phase, 'flag')
		const buffering = intake.writeHeld()
		if (buffering) intake.activityAt = now
		const { day, rows } = this.#meter.charge(now)
		if (this.#meter.unsaved() >= SAVE_EVERY_ROWS) {
			this.#write({ ...this.#state, budgetDay: day, budgetRows: rows })
		}
		const verdict = judge(run.phase, { now, startedAt: run.startedAt, activityAt: intake.activityAt, buffering, budgetSpent: rows >= this.#deps.budget.limit }, this.timing)
		if (verdict.done) return this.#end(run, { kind: verdict.stop }, { ending: verdict.stop, message: STOP_MESSAGE[verdict.stop] })
		run.timer = setTimeout(() => this.#evaluate(), Math.max(0, verdict.recheckAt - now))
	}

	/** Decides the run's end. A stop from the inside also closes the socket, which releases the buffer into ingest first. */
	#end(run: Active, end: RunEnd, close?: { ending: RunStop | 'failed'; message: string }): void {
		run.phase = advance(run.phase, 'stop')
		clearTimeout(run.timer)
		run.timer = undefined
		if (close) this.#deps.session.concludeRun(close.ending, close.message)
		run.done.resolve(end)
	}

	async #finish(run: Active, end: RunEnd): Promise<SyncReport> {
		const { interval } = this.#deps
		const now = Date.now()
		const totals = run.intake?.totals
		const rowsWritten = rowsOf(this.#deps.sql) - run.rowsStart
		const safe = 'message' in end ? { ...end, message: redact(end.message) } : end
		const next = applyRun(this.#state, safe, { now, intervalMs: interval.ms, newestMessageAt: totals?.newestMessageAt ?? null, budget: this.#meter.charge(now) })
		this.#write(next)
		const counters = totals ? countersOf(totals, rowsWritten) : { ...EMPTY_COUNTERS, rowsWritten }
		const durationMs = now - run.startedAt
		const stopped = end.kind === 'drained' || end.kind === 'deadline' || end.kind === 'budget' ? end.kind : undefined // ended by its own rule
		log(syncLine(this.#deps.account, this.#line({ trigger: run.trigger, run: next.lastOutcome, durationMs, state: next, counters, ended: stopped, firstFailure: totals?.firstFailure })))
		this.#active = undefined // before the schedule is set, which a run in flight leaves to itself
		await this.ensureScheduled()
		if (end.kind === 'drained' || end.kind === 'deadline' || end.kind === 'budget') {
			const { lastSuccessAt, nextSyncAt } = next
			return { ok: true, result: { ...counters, outcome: end.kind === 'drained' ? 'ok' : 'partial', trigger: run.trigger, joined: false, startedAt: run.startedAt, durationMs, ended: end.kind, historyStopped: totals?.historyStopped ?? null, firstFailure: totals?.firstFailure ?? null, newestMessageAt: totals?.newestMessageAt ?? null, lastSuccessAt, nextSyncAt } }
		}
		return { ok: false, failure: failureOf(end, now) }
	}

	/** A throw out of the run's own code (a failed write, for one). The run still ends: it records what it can, closes nothing twice, and leaves the next alarm set. */
	async #crashed(run: Active, err: unknown): Promise<SyncReport> {
		clearTimeout(run.timer)
		const message = describeError(err)
		const now = Date.now()
		const state = applyRun(run.before, { kind: 'failed', code: 'internal', message: redact(message) }, { now, intervalMs: this.#deps.interval.ms, newestMessageAt: null, budget: this.#meter.charge(now) })
		this.#keep(state)
		log(syncLine(this.#deps.account, this.#line({ trigger: run.trigger, run: 'failed', durationMs: now - run.startedAt, state: { ...state, lastError: { code: 'internal', message } } })))
		this.#active = undefined
		await this.ensureScheduled()
		return { ok: false, failure: { code: 'internal', message } }
	}
}

/** The command failure a run that did not end by its own rule becomes. */
function failureOf(end: Exclude<RunEnd, { kind: 'drained' | 'deadline' | 'budget' }>, now: number): SyncFailure {
	switch (end.kind) {
		case 'failed':
			return { code: end.code, message: end.message }
		case 'revoked':
			return { code: 'upstream', message: `WhatsApp logged this device out, so the session is revoked: ${end.message}` }
		case 'cancelled':
			return { code: 'conflict', message: end.message }
		case 'skipped':
			return { code: 'budget', message: end.message, retryAfterSeconds: secondsToReset(now) }
	}
}
