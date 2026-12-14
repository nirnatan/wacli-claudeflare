import type { Sql } from '../db/sql'
import { alarmLine, log, redact, syncLine } from '../log'
import type { SyncLogged } from '../log'
import { BudgetMeter, RESERVE_ROWS, secondsToReset } from './budget'
import type { RowsBudget } from './budget'
import { withTimeout } from './connection'
import type { ConnectionEnded, SocketContext } from './connection'
import { describeError } from './errors'
import type { GroupFetchReport, GroupFetchStore, GroupFetchWhy } from './group-fetch'
import { EMPTY_COUNTERS, Intake } from './intake'
import type { DrainReport, SyncCounters } from './intake'
import type { Session } from './session'
import type { WaSocket } from './socket-options'
import { judge, SYNC_TIMING } from './sync-run'
import type { OpenPhase, RunStop, SyncTiming } from './sync-run'
import type { SyncInterval } from './sync-interval'
import { alarmAt, applyRun, startRun } from './sync-state'
import type { RecordedEnd, RunEnd, SyncErrorCode, SyncOutcome, SyncState, SyncStateStore, SyncTrigger } from './sync-state'

/** What a sync returns to its caller, an agent first: what arrived, and when the next run is. */
export interface SyncResult {
	outcome: 'ok' | 'partial'
	ended: RunStop
	joined: boolean // this caller joined a run already in flight
	messagesStored: number
	newestMessageAt: number | null // among the messages this run stored
	nextSyncAt: number | null
	durationMs: number
	counters: SyncCounters // what ingest counted, for diagnosis; `rowsWritten` is every row the run wrote, before its final `sync_state` write
	groupFetch?: GroupFetchReport // present when the run asked WhatsApp for the groups the account is in
}

export interface SyncFailure {
	code: 'conflict' | 'upstream' | 'timeout' | 'budget' | 'internal'
	message: string
	retryAfterSeconds?: number // for `budget`: seconds to the next 00:00 UTC
}

export type SyncReport = { ok: true; result: SyncResult } | { ok: false; failure: SyncFailure }

/** What `GET /status` reports about the schedule: the `sync_state`, the day's budget and the database. */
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
	groups: GroupFetchStore
	session: Pick<Session<Intake>, 'state' | 'openForRun' | 'concludeRun'>
	interval: SyncInterval
	budget: RowsBudget
}

/** The group query of a run, from the moment it is asked until the run reports it. */
interface GroupQuery {
	readonly why: GroupFetchWhy
	readonly startedAt: number
	result?: GroupFetchReport['result'] // absent while it is in flight
	count?: number
	ms?: number
}

/** The whole state of a run. Only an open run has a socket, and so an intake and a timer. */
type Stage = { phase: 'connecting' } | { phase: OpenPhase; intake: Intake; timer: ReturnType<typeof setTimeout> | undefined } | { phase: 'done' }

interface Active {
	readonly trigger: SyncTrigger
	readonly startedAt: number
	readonly lateMs: number | undefined // how long after `next_sync_at` the alarm that started it fired
	readonly rowsAtStart: number
	readonly before: SyncState // the state when it started, which a failed record of its end is recorded against
	readonly result: PromiseWithResolvers<SyncReport>
	stage: Stage
	groupsAsked: boolean // decided once, at the flag
	groupQuery?: GroupQuery
}

const NOT_PAIRED = {
	unpaired: 'the account is not paired',
	pairing: 'the account is pairing, so it cannot sync yet',
	revoked: 'the session was revoked; run auth.logout and pair again',
} as const

/** How long a check that found the alarm right is trusted by a request. A read asked the alarm API on every call before; now it asks at most once in this time. */
export const SCHEDULE_TRUST_MS = 60_000

const SAVE_EVERY_ROWS = 1_000 // a run cut by a deploy loses at most this many rows from the day's count

const internal = (err: unknown): RunEnd => ({ kind: 'failed', code: 'internal', message: describeError(err) })

const redacted = (end: RunEnd): RunEnd => ('message' in end ? { ...end, message: redact(end.message) } : end) // `sync_state` is read back by `GET /status`

/** What the end of a connection that the run did not end means for the run. */
function endedBy({ ending, message }: ConnectionEnded): RunEnd {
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
			return { kind: 'failed', code: 'upstream', message }
	}
}

/** The command failure a run that did not stop by its own rule becomes. */
function failureOf(end: Exclude<RunEnd, { kind: 'stopped' }>, now: number): SyncFailure {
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

/** Runs the sync, one run per account at a time: a second caller joins the run in flight, so there is one socket. `run` never throws. */
export class SyncRunner implements SyncPort {
	timing: SyncTiming = SYNC_TIMING // tests shorten it
	readonly #deps: SyncDeps
	readonly #meter: BudgetMeter
	#state: SyncState // what `sync_state` holds, or would hold if a write failed: the schedule runs on this, never on a stale row
	#active: Active | undefined
	#overdueFrom: number | null = null // the `next_sync_at` that `alarmAt` moved forward because it had passed: a run is late from it, not from the moved time
	#looking = false
	#scheduling: Promise<unknown> = Promise.resolve()
	#trustedUntil = 0 // until when a request may skip `ensureScheduled`: set by a check that left the alarm right, cleared when one starts or fails

	constructor(deps: SyncDeps) {
		this.#deps = deps
		this.#state = deps.state.load()
		this.#meter = new BudgetMeter(deps.sql, { day: this.#state.budgetDay, rows: this.#state.budgetRows }, Date.now())
	}

	/** Passed to the `Connection`, which owns what it returns: the tap and the ingest handler, on each socket before anything else can happen to it. */
	attach = (socket: WaSocket, context: SocketContext): Intake => new Intake(socket, context, this.#deps.sql, () => this.#evaluate())

	/** Called with every connection that ends. It ends the run too, unless the run ended it. */
	connectionEnded(report: ConnectionEnded): void {
		if (this.#active) void this.#done(this.#active, endedBy(report))
	}

	run(trigger: SyncTrigger): Promise<SyncReport> {
		const running = this.#active
		if (running) return running.result.promise.then((report) => (report.ok ? { ok: true, result: { ...report.result, joined: true } } : report))
		const { kind } = this.#deps.session.state
		if (kind !== 'paired') return Promise.resolve(this.#refuse(trigger, NOT_PAIRED[kind]))
		const now = Date.now()
		const due = this.#overdueFrom ?? this.#state.nextSyncAt
		this.#overdueFrom = null
		const run: Active = {
			trigger,
			startedAt: now,
			lateMs: trigger === 'alarm' && due !== null ? Math.max(0, now - due) : undefined,
			rowsAtStart: this.#meter.written,
			before: this.#state,
			result: Promise.withResolvers(),
			stage: { phase: 'connecting' },
			groupsAsked: false,
		}
		this.#active = run
		void this.#start(run)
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

	/** At startup, a `running` record still set means the run died with the old instance: a deploy or an eviction. Records it. The next alarm follows from `ensureScheduled`. */
	recover(): void {
		const { running } = this.#state
		if (!running) return
		const now = Date.now()
		const next = this.#next({ kind: 'interrupted' }, now, null)
		this.#keep(next)
		log(syncLine(this.#deps.account, this.#line({ trigger: running.trigger, run: 'interrupted', durationMs: now - running.since, state: next })))
	}

	/** Makes the alarm match the state: at `next_sync_at` for a paired account, none for any other. Never throws: a failure is an `alarm` line and `false`. */
	ensureScheduled(): Promise<boolean> {
		this.#trustedUntil = 0 // a check in flight is not yet an answer
		const turn = this.#scheduling.then(async () => {
			const ok = await this.#schedule() // one at a time: two that interleave around their awaits can leave the alarm and the state apart
			this.#trustedUntil = ok ? Date.now() + SCHEDULE_TRUST_MS : 0
			return ok
		})
		this.#scheduling = turn
		return turn
	}

	/** Whether a request may skip `ensureScheduled`: a run in flight sets the alarm itself, and a check that found it right a moment ago still holds. A failed check is never trusted, so the next request repeats it. */
	scheduleTrusted(): boolean {
		return this.#active !== undefined || Date.now() < this.#trustedUntil
	}

	async #schedule(): Promise<boolean> {
		if (this.#active) return true
		const startedAt = Date.now()
		try {
			const { sql, session, interval } = this.#deps
			const alarm = await sql.getAlarm()
			const state = this.#state // read after the await, so a run that started meanwhile keeps its record
			if (session.state.kind !== 'paired') {
				this.#overdueFrom = null
				if (alarm !== null) await sql.deleteAlarm()
				if (state.nextSyncAt !== null) this.#keep({ ...state, nextSyncAt: null })
				return true
			}
			const now = Date.now()
			if (alarm !== null && alarm <= now && alarm === state.nextSyncAt) return true // due and not yet delivered: Cloudflare fires it. Inside `alarm()` `getAlarm()` reads null
			const due = alarmAt(state, now, interval.ms)
			if (alarm !== due) await sql.setAlarm(due)
			if (due !== state.nextSyncAt) {
				this.#overdueFrom = state.nextSyncAt // past, or null for a first schedule
				this.#keep({ ...state, nextSyncAt: due })
			}
			return true
		} catch (err) {
			log(alarmLine(this.#deps.account, Date.now() - startedAt, describeError(err)))
			return false
		}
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

	#next(end: RecordedEnd, now: number, newestMessageAt: number | null, prev = this.#state): SyncState & { lastOutcome: SyncOutcome } {
		return applyRun(prev, end, { now, intervalMs: this.#deps.interval.ms, newestMessageAt, budget: this.#meter.charge(now) })
	}

	#line({ trigger, run, durationMs, state, counters = EMPTY_COUNTERS, ended, lateMs, drain, groupFetch }: { trigger: SyncTrigger; run: SyncOutcome; durationMs: number; state: SyncState; counters?: SyncCounters; ended?: RunStop; lateMs?: number; drain?: DrainReport; groupFetch?: GroupFetchReport }): SyncLogged {
		const { budget, interval } = this.#deps
		return {
			trigger,
			run,
			durationMs,
			...(ended ? { ended } : {}),
			...(lateMs === undefined ? {} : { lateMs }),
			error: state.lastError ?? undefined,
			counters,
			...(drain ? { drain } : {}),
			...(groupFetch ? { groupFetch } : {}),
			consecutiveFailures: state.consecutiveFailures,
			budgetRows: state.budgetRows,
			budgetLimit: budget.limit,
			...(budget.fallback ? { budgetFallback: true as const } : {}),
			...(interval.fallback ? { intervalFallback: true as const } : {}),
		}
	}

	/** An account that is not paired: the run never starts, and only its line records it, so a caller that retries costs no rows. */
	#refuse(trigger: SyncTrigger, message: string): SyncReport {
		log(syncLine(this.#deps.account, this.#line({ trigger, run: 'skipped', durationMs: 0, state: { ...this.#state, lastError: { code: 'conflict', message } } })))
		return { ok: false, failure: { code: 'conflict', message } }
	}

	async #start(run: Active): Promise<void> {
		try {
			const left = this.#deps.budget.limit - this.#meter.charge(run.startedAt).rows
			if (left < RESERVE_ROWS) {
				await this.#done(run, { kind: 'skipped', message: `${Math.max(0, left)} of today's ${this.#deps.budget.limit} budget rows are left, under the reserve of ${RESERVE_ROWS}` })
				return
			}
			this.#write(startRun(this.#state, run.trigger, run.startedAt))
			const intake = await this.#deps.session.openForRun(run.trigger)
			if (run.stage.phase === 'done') return // the connection ended while it opened
			if (intake) {
				run.stage = { phase: 'draining', intake, timer: undefined }
				this.#evaluate()
			} else await this.#done(run, { kind: 'failed', code: 'upstream', message: 'could not connect' })
		} catch (err) {
			await this.#done(run, internal(err))
		}
	}

	/** Looks at the signals and either ends the run or sets the one timer that looks again. Called on every map, on the flag, and by that timer. */
	#evaluate(): void {
		const run = this.#active
		if (!run || this.#looking) return // a socket nobody is syncing on still stores what it receives; a map that a look writes is seen by that look
		this.#looking = true
		try {
			this.#look(run)
		} catch (err) {
			void this.#done(run, internal(err)) // a timer that threw would leave the socket open and the object billed
		} finally {
			this.#looking = false
		}
	}

	#look(run: Active): void {
		const { stage } = run
		if (stage.phase === 'connecting' || stage.phase === 'done') return
		const { intake } = stage
		clearTimeout(stage.timer)
		const now = Date.now()
		if (intake.flagAt !== null) {
			stage.phase = 'settling'
			this.#askGroups(run, intake)
		}
		const buffering = intake.writeHeld()
		const { day, rows } = this.#meter.charge(now)
		if (this.#meter.unsaved() >= SAVE_EVERY_ROWS) this.#write({ ...this.#state, budgetDay: day, budgetRows: rows })
		const verdict = judge(stage.phase, { now, startedAt: run.startedAt, activityAt: intake.activityAt, buffering, queryPending: run.groupQuery !== undefined && run.groupQuery.result === undefined, budgetSpent: rows >= this.#deps.budget.limit }, this.timing)
		if (verdict.done) void this.#done(run, { kind: 'stopped', stop: verdict.stop })
		else stage.timer = setTimeout(() => this.#evaluate(), verdict.recheckAt - now)
	}

	/**
	 * Once the queue was sent (so what it held about a group is stored first), asks WhatsApp for every group the account is in when `GroupFetchStore` says
	 * so. Baileys emits the answer as `groups.update`, which ingest stores; the run waits for it up to `groupQueryMs` and never fails on it.
	 */
	#askGroups(run: Active, intake: Intake): void {
		if (run.groupsAsked) return
		run.groupsAsked = true
		const now = Date.now()
		const why = this.#deps.groups.due(now)
		if (why === null) return
		const query: GroupQuery = { why, startedAt: now }
		run.groupQuery = query
		void this.#fetchGroups(run, intake, query)
	}

	async #fetchGroups(run: Active, intake: Intake, query: GroupQuery): Promise<void> {
		try {
			const count = await withTimeout(intake.fetchGroups(), this.timing.groupQueryMs, undefined)
			if (run.stage.phase === 'done') return // the run ended first and reported the query `cut`
			if (count === undefined) query.result = 'timeout'
			else {
				this.#deps.groups.record(Date.now())
				Object.assign(query, { result: 'ok', count })
			}
		} catch {
			if (run.stage.phase === 'done') return
			query.result = 'failed' // a refusal, a closed socket, or the answer's own write: the query is a convenience, so the run goes on
		}
		query.ms = Date.now() - query.startedAt
		this.#evaluate()
	}

	/** The one exit of a run, for every ending: the socket ended, `sync_state` written (or `failed`/`internal` when that write fails), the line, the alarm, the report. */
	async #done(run: Active, end: RunEnd): Promise<void> {
		const { stage } = run
		if (stage.phase === 'done') return
		run.stage = { phase: 'done' }
		const intake = stage.phase === 'connecting' ? undefined : stage.intake
		const drain = intake?.drain(Date.now()) // before the final flush, which would make every run's last map its own
		if (stage.phase !== 'connecting') {
			clearTimeout(stage.timer)
			this.#deps.session.concludeRun(stage.intake)
		}
		const now = Date.now()
		const counters = { ...(intake?.totals ?? EMPTY_COUNTERS), rowsWritten: this.#meter.written - run.rowsAtStart }
		let recorded = end
		let next = this.#next(redacted(end), now, counters.newestMessageAt)
		try {
			this.#write(next)
		} catch (err) {
			recorded = internal(err)
			next = this.#next(redacted(recorded), now, null, run.before)
			this.#keep(next)
		}
		const durationMs = now - run.startedAt
		const ended = recorded.kind === 'stopped' ? recorded.stop : undefined
		const { groupQuery: query } = run
		const groupFetch: GroupFetchReport | undefined = query && { why: query.why, result: query.result ?? 'cut', ...(query.count === undefined ? {} : { count: query.count }), ms: query.ms ?? now - query.startedAt }
		log(syncLine(this.#deps.account, this.#line({ trigger: run.trigger, run: next.lastOutcome, durationMs, state: next, counters, ended, lateMs: run.lateMs, drain, groupFetch })))
		this.#active = undefined // before the schedule is set, which a run in flight leaves to itself
		await this.ensureScheduled()
		run.result.resolve(
			recorded.kind === 'stopped'
				? { ok: true, result: { outcome: next.lastOutcome === 'ok' ? 'ok' : 'partial', ended: recorded.stop, joined: false, messagesStored: counters.messagesStored, newestMessageAt: counters.newestMessageAt, nextSyncAt: next.nextSyncAt, durationMs, counters, ...(groupFetch ? { groupFetch } : {}) } }
				: { ok: false, failure: failureOf(recorded, now) },
		)
	}
}
