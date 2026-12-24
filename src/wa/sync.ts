import type { Sql } from '../db/sql'
import { isoTime } from '../read/time'
import type { IsoTime } from '../read/types'
import { alarmLine, log, redact, syncLine } from '../log'
import type { SyncLogged } from '../log'
import { BudgetMeter, limitOf, nextAttemptAfterBudget, pairingLimit, RESERVE_ROWS, secondsToReset } from './budget'
import type { RowsBudget } from './budget'
import { APP_STATE } from './app-state'
import type { AppStateReport } from './app-state'
import type { ConnectionEnded, SocketContext } from './connection'
import { describeError } from './errors'
import { GROUP_QUERY } from './group-fetch'
import type { AskedResult, GroupFetchReport, GroupFetchStore, GroupFetchWhy } from './group-fetch'
import { EMPTY_COUNTERS, Intake } from './intake'
import type { AppStateDebt, DrainReport, SyncCounters } from './intake'
import type { Session } from './session'
import type { WaSocket } from './socket-options'
import { judge, SYNC_TIMING } from './sync-run'
import type { Hold, OpenPhase, RunStop, SyncTiming } from './sync-run'
import type { SyncIntervalStore } from './sync-interval'
import { awakeAt, isQuiet } from './quiet-hours'
import type { QuietHours, QuietHoursStore } from './quiet-hours'
import { alarmAt, applyRun, backoffMs, startRun } from './sync-state'
import type { RecordedEnd, RunEnd, SyncErrorCode, SyncOutcome, SyncState, SyncStateStore, SyncTrigger } from './sync-state'

/** What a run returns to its caller, an agent first: what arrived, and when the next run is. */
export interface SyncRan {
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

/** A command within `SYNC_TIMING.commandCooldownMs` of a run a command started and that ended `ok`: nothing ran, and the store is as fresh as that run. */
export interface SyncHeld {
	outcome: 'held'
	lastRunEndedAt: IsoTime
	retryAfterMs: number // until a command runs again
}

export type SyncResult = SyncRan | SyncHeld

export interface SyncFailure {
	code: 'conflict' | 'upstream' | 'timeout' | 'budget' | 'internal'
	message: string
	retryAfterSeconds?: number // for `budget`: seconds to the next 00:00 UTC
}

export type SyncReport = { ok: true; result: SyncResult } | { ok: false; failure: SyncFailure }

type RunReport = { ok: true; result: SyncRan } | { ok: false; failure: SyncFailure }

/** The schedule's health: the `sync_state`, the day's budget and the database. `auth.status` carries it to the account page; `account.status` reads a part. */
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
	intervalMinutes: number // the one in force
	chosenIntervalMinutes: number | null // the owner's, from the account page
	defaultIntervalMinutes: number // the deploy setting
	quietHours: QuietHours | null
	asleep: boolean // the quiet hours hold now, so no scheduled run starts
	budget: { day: string; rows: number; limit: number; left: number }
	databaseSize: number
}

/** The part of the runner a command sees. */
export interface SyncPort {
	run(trigger: SyncTrigger): Promise<SyncReport>
	status(): SyncStatus
	chooseInterval(minutes: number | null): Promise<void>
	chooseQuietHours(hours: QuietHours | null): Promise<void>
}

export interface SyncDeps {
	account: string
	sql: Sql
	state: SyncStateStore
	groups: GroupFetchStore
	session: Pick<Session<Intake>, 'state' | 'openForRun' | 'concludeRun'>
	interval: SyncIntervalStore
	quiet: QuietHoursStore
	budget: RowsBudget
}

/** The group query of a run: in flight, settled with what the run reports, or not asked for want of time. */
type GroupQuery =
	| { readonly state: 'pending'; readonly why: GroupFetchWhy; readonly startedAt: number }
	| { readonly state: 'settled'; readonly startedAt: number; readonly report: GroupFetchReport & { result: AskedResult } }
	| { readonly state: 'notAsked'; readonly report: GroupFetchReport & { result: 'late' } }

/** The run's own call of the app-state sync a cut first sync still owes: in flight, settled, or not made, and why. */
type AppStateCall =
	| { readonly state: 'pending'; readonly startedAt: number }
	| { readonly state: 'settled'; readonly failed: boolean; readonly ms: number }
	| { readonly state: 'notAsked'; readonly result: 'noKeys' | 'late' }

/** The whole state of a run. Only an open run has a socket, and so an intake and a timer. */
type Stage = { phase: 'connecting' } | { phase: OpenPhase; intake: Intake; timer: ReturnType<typeof setTimeout> | undefined } | { phase: 'done' }

interface Active {
	readonly trigger: SyncTrigger
	readonly startedAt: number
	readonly lateMs: number | undefined // how long after `next_sync_at` the alarm that started it fired
	readonly rowsAtStart: number
	readonly readsAtStart: number
	readonly before: SyncState // the state when it started, which a failed record of its end is recorded against
	readonly result: PromiseWithResolvers<RunReport>
	stage: Stage
	holds: Hold[]
	groups?: GroupQuery
	appState?: AppStateCall
}

const NOT_PAIRED = {
	unpaired: 'the account is not paired',
	pairing: 'the account is pairing, so it cannot sync yet',
	revoked: 'the session was revoked; run auth.logout and pair again',
} as const

export const HISTORY_MESSAGE_LIMIT = 2_500 // history messages stored per connection (about 17,500 budget rows at 7 a message): a guess, PLAN.md "History on first pairing"

/**
 * Rows a run may read before it stops itself: a quarter of the 5,000,000 a day the Free plan gives every account together, which a first sync once
 * spent alone and closed the service until 00:00 UTC. A legitimate first sync must stay far below it, because a stop loses the history chunks already
 * acknowledged: it read 48,768 on the `test/sync-reads.test.ts` fixture and 154,750 at five times its size, without Baileys' own key-store reads, which
 * the fake does not make, so the bound is eight times the larger figure. The other three quarters are the day's: 96 ordinary runs, which read little,
 * and an agent's reads. It counts every read of the object while the run is open, a command's included: exact per run would need every read tagged,
 * and a run's seconds of commands read a few thousand rows at most.
 */
export const RUN_READS_LIMIT = 1_250_000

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
	historyMessageLimit = HISTORY_MESSAGE_LIMIT // so do tests
	readsLimit = RUN_READS_LIMIT // and this
	readonly #deps: SyncDeps
	readonly #meter: BudgetMeter
	#state: SyncState // what `sync_state` holds, or would hold if a write failed: the schedule runs on this, never on a stale row
	#active: Active | undefined
	#sending: Promise<void> | undefined // the job `exclusive` is running: no run starts meanwhile, and a caller that asks for one waits for it
	#commandOkAt: number | undefined // when the last run a command started ended `ok`, until any run ends otherwise; in memory only, so a restarted object runs the next command
	#overdueFrom: number | null = null // the `next_sync_at` that `alarmAt` moved forward because it had passed: a run is late from it, not from the moved time
	#looking = false
	#scheduling: Promise<unknown> = Promise.resolve()

	constructor(deps: SyncDeps) {
		this.#deps = deps
		this.#state = deps.state.load()
		this.#meter = new BudgetMeter(deps.sql, { day: this.#state.budgetDay, rows: this.#state.budgetRows }, Date.now())
	}

	/** Passed to the `Connection`, which owns what it returns: the tap and the ingest handler, on each socket before anything else can happen to it. */
	attach = (socket: WaSocket, context: SocketContext): Intake => {
		const bound = this.#historyBound(context)
		return new Intake(socket, context, this.#deps.sql, () => this.#evaluate(), (stored) => this.#historyAllowance(stored, bound))
	}

	/**
	 * The day's rows a history set on this socket may bring the count to, decided when the socket is built, so a map flushed after its run ended gets
	 * the same rule. Half the day's budget, so live messages keep the other half; but while the first sync is unfinished (the pairing's own sockets, or
	 * creds that still owe its app-state sync after a cut) the run's limit less the reserve: app state's contacts, which Baileys syncs beside the
	 * history, would otherwise take the half, and WhatsApp sends that history once.
	 */
	#historyBound({ openedBy, creds }: SocketContext): number {
		const { budget } = this.#deps
		if (openedBy === 'pairing' || openedBy === 'pairingRestart') return pairingLimit(budget) - RESERVE_ROWS
		if (creds.appStateOwed !== undefined) return budget.limit - RESERVE_ROWS
		return Math.floor(budget.limit / 2)
	}

	/** What a history set may still write: the cap less what this socket stored, and rows up to the socket's bound. */
	#historyAllowance(stored: number, bound: number): { messages: number; rows: number } {
		const { rows } = this.#meter.charge(Date.now())
		return { messages: Math.max(0, this.historyMessageLimit - stored), rows: Math.max(0, bound - rows) }
	}

	/** The timing of one run: the first sync has the longer deadline. */
	#timingOf(run: Active): SyncTiming {
		return run.trigger === 'pairing' ? { ...this.timing, deadlineMs: this.timing.firstDeadlineMs } : this.timing
	}

	/** Called with every connection that ends. It ends the run too, unless the run ended it. */
	connectionEnded(report: ConnectionEnded): void {
		if (this.#active) void this.#done(this.#active, endedBy(report))
	}

	/**
	 * Runs `job` alone: after the run in flight has ended and before the next starts, so a send has the connection to itself and no run ends the
	 * socket under it. A run asked for meanwhile (an alarm, a command) starts when the job is done. The jobs go one at a time.
	 */
	async exclusive<T>(job: () => Promise<T>): Promise<T> {
		for (;;) {
			if (this.#sending) await this.#sending
			else if (this.#active) await this.#active.result.promise
			else break // no await between this check and the claim below
		}
		const done = Promise.withResolvers<void>()
		this.#sending = done.promise
		try {
			return await job()
		} finally {
			this.#sending = undefined
			done.resolve()
		}
	}

	run(trigger: SyncTrigger): Promise<SyncReport> {
		if (this.#sending) return this.#sending.then(() => this.run(trigger))
		const running = this.#active
		if (running) return running.result.promise.then((report) => (report.ok ? { ok: true, result: { ...report.result, joined: true } } : report))
		const { kind } = this.#deps.session.state
		if (kind !== 'paired') return Promise.resolve(this.#refuse(trigger, NOT_PAIRED[kind]))
		const now = Date.now()
		if (trigger === 'alarm' && isQuiet(this.#deps.quiet.value, now)) return Promise.resolve(this.#refuse(trigger, 'the alarm fired in the quiet hours, so nothing ran')) // delivered late: `ensureScheduled` moves the next one to the wake time
		const okAt = this.#commandOkAt
		if (trigger === 'command' && okAt !== undefined && now - okAt < this.timing.commandCooldownMs) return Promise.resolve({ ok: true, result: { outcome: 'held', lastRunEndedAt: isoTime(okAt), retryAfterMs: okAt + this.timing.commandCooldownMs - now } })
		const due = this.#overdueFrom ?? this.#state.nextSyncAt
		this.#overdueFrom = null
		const run: Active = {
			trigger,
			startedAt: now,
			lateMs: trigger === 'alarm' && due !== null ? Math.max(0, now - due) : undefined,
			rowsAtStart: this.#meter.written,
			readsAtStart: this.#deps.sql.counts.read,
			before: this.#state,
			result: Promise.withResolvers(),
			stage: { phase: 'connecting' },
			holds: [],
		}
		this.#active = run
		void this.#start(run)
		return run.result.promise
	}

	status(): SyncStatus {
		const state = this.#state
		const { day, rows } = this.#meter.charge(Date.now())
		const { budget } = this.#deps
		const limit = this.#active ? limitOf(budget, this.#active.trigger) : budget.limit // the limit in force: a pairing's run may pass the configured one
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
			chosenIntervalMinutes: this.#deps.interval.chosenMinutes,
			defaultIntervalMinutes: this.#deps.interval.defaultMinutes,
			quietHours: this.#deps.quiet.value,
			asleep: isQuiet(this.#deps.quiet.value, Date.now()),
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

	/** Stores the owner's interval and, when the one in force changed, retimes the next sync. */
	async chooseInterval(minutes: number | null): Promise<void> {
		const { interval } = this.#deps
		const before = interval.ms
		interval.set(minutes, Date.now())
		if (interval.ms !== before) await this.ensureScheduled(() => this.#retime())
	}

	/** Stores the owner's quiet hours and, when they changed, retimes the next sync. */
	async chooseQuietHours(hours: QuietHours | null): Promise<void> {
		if (this.#deps.quiet.set(hours, Date.now())) await this.ensureScheduled(() => this.#retime())
	}

	/**
	 * Sets the next sync again under the settings in force: the wait counted from now, or, for a wait for the day's budget, the same reset. A run in
	 * flight reads the settings when it ends.
	 */
	#retime(): void {
		const { nextSyncAt, lastAttemptAt, lastError, consecutiveFailures } = this.#state
		if (this.#active || nextSyncAt === null) return
		const now = Date.now()
		const at = lastError?.code === 'budget' ? nextAttemptAfterBudget(lastAttemptAt ?? now) : now + backoffMs(this.#deps.interval.ms, consecutiveFailures)
		this.#overdueFrom = null
		this.#keep({ ...this.#state, nextSyncAt: awakeAt(this.#deps.quiet.value, at) })
	}

	/** Makes the alarm match the state: at `next_sync_at` for a paired account, none for any other. `first` changes the state in the same turn and must not throw. Never throws: a failure is an `alarm` line and `false`. */
	ensureScheduled(first?: () => void): Promise<boolean> {
		const turn = this.#scheduling.then(() => {
			first?.()
			return this.#schedule()
		}) // one at a time: two that interleave around their awaits can leave the alarm and the state apart
		this.#scheduling = turn
		return turn
	}

	async #schedule(): Promise<boolean> {
		if (this.#active) return true
		const startedAt = Date.now()
		try {
			const { sql, session, interval, quiet } = this.#deps
			const alarm = await sql.getAlarm()
			const state = this.#state // read after the await, so a run that started meanwhile keeps its record
			if (session.state.kind !== 'paired') {
				this.#overdueFrom = null
				this.#commandOkAt = undefined // a run of the old pairing
				if (alarm !== null) await sql.deleteAlarm()
				if (state.nextSyncAt !== null) this.#keep({ ...state, nextSyncAt: null })
				return true
			}
			const now = Date.now()
			if (alarm !== null && alarm <= now && alarm === state.nextSyncAt) return true // due and not yet delivered: Cloudflare fires it. Inside `alarm()` `getAlarm()` reads null
			const due = alarmAt(state, now, interval.ms, quiet.value)
			if (alarm !== due) await sql.setAlarm(due)
			if (due !== state.nextSyncAt) {
				this.#overdueFrom = state.nextSyncAt !== null && state.nextSyncAt <= now && !isQuiet(quiet.value, now) ? state.nextSyncAt : null // the quiet hours are not lateness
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
		return applyRun(prev, end, { now, intervalMs: this.#deps.interval.ms, quiet: this.#deps.quiet.value, newestMessageAt, budget: this.#meter.charge(now) })
	}

	#line({ trigger, run, durationMs, state, counters = EMPTY_COUNTERS, ended, lateMs, drain, groupFetch, appState }: { trigger: SyncTrigger; run: SyncOutcome; durationMs: number; state: SyncState; counters?: SyncCounters; ended?: RunStop; lateMs?: number; drain?: DrainReport; groupFetch?: GroupFetchReport; appState?: AppStateReport }): SyncLogged {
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
			...(appState ? { appState } : {}),
			consecutiveFailures: state.consecutiveFailures,
			budgetRows: state.budgetRows,
			budgetLimit: limitOf(budget, trigger),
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
			const limit = limitOf(this.#deps.budget, run.trigger)
			const left = limit - this.#meter.charge(run.startedAt).rows
			if (left < RESERVE_ROWS) {
				await this.#done(run, { kind: 'skipped', message: `${Math.max(0, left)} of today's ${limit} budget rows are left, under the reserve of ${RESERVE_ROWS}` })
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
		if (stage.phase === 'draining' && intake.flagAt !== null) {
			stage.phase = 'settling'
			this.#askGroups(run, intake, now)
			this.#askAppState(run, intake, now)
		}
		intake.continueQueue(now)
		const buffering = intake.writeHeld()
		const { day, rows } = this.#meter.charge(now)
		if (this.#meter.unsaved() >= SAVE_EVERY_ROWS) this.#write({ ...this.#state, budgetDay: day, budgetRows: rows })
		const timing = this.#timingOf(run)
		const chunk = intake.historyPendingAt
		const holds: Hold[] = chunk === null ? run.holds : [...run.holds, { name: 'history', startedAt: chunk, boundMs: timing.historyHoldMs }] // on every run: a chunk acknowledged and not yet stored is work no map or buffer shows
		const verdict = judge(stage.phase, { now, startedAt: run.startedAt, activityAt: intake.activityAt, buffering, holds, awaitingHistory: run.trigger === 'pairing' && !intake.historyComplete, budgetSpent: rows >= limitOf(this.#deps.budget, run.trigger), readsSpent: this.#deps.sql.counts.read - run.readsAtStart >= this.readsLimit }, timing) // read at each look: one map's reads can pass the bound before the next
		if (verdict.done) void this.#done(run, { kind: 'stopped', stop: verdict.stop })
		else stage.timer = setTimeout(() => this.#evaluate(), verdict.recheckAt - now)
	}

	/**
	 * Once the queue was sent (so what it held about a group is stored first), asks WhatsApp for every group the account is in when `GroupFetchStore`
	 * says so. The run holds open for the answer up to `GROUP_QUERY.holdMs`; the query itself may run to the run's deadline, and never fails the run.
	 * With less than the hold left it does not ask: Baileys reads a timeout of 0 as none, and the run would end with the query in flight.
	 */
	#askGroups(run: Active, intake: Intake, now: number): void {
		const why = this.#deps.groups.due(now)
		if (why === null) return
		const leftMs = run.startedAt + this.#timingOf(run).deadlineMs - now
		if (leftMs < GROUP_QUERY.holdMs) {
			run.groups = { state: 'notAsked', report: { why, result: 'late', ms: 0 } }
			return
		}
		run.groups = { state: 'pending', why, startedAt: now }
		run.holds.push({ name: 'groups', startedAt: now, boundMs: GROUP_QUERY.holdMs })
		void this.#fetchGroups(run, intake, why, now, leftMs)
	}

	async #fetchGroups(run: Active, intake: Intake, why: GroupFetchWhy, startedAt: number, timeoutMs: number): Promise<void> {
		const answer = await intake.fetchGroups(timeoutMs).then(
			(count) => (count === null ? { result: 'timeout' as const } : { result: 'ok' as const, count }),
			() => ({ result: 'failed' as const }), // a refusal or a closed socket
		)
		if (run.stage.phase === 'done') return // the run ended first and reports it `cut`
		run.groups = { state: 'settled', startedAt, report: { why, ...answer, ms: Date.now() - startedAt } }
		run.holds = run.holds.filter((hold) => hold.name !== 'groups')
		this.#evaluate()
	}

	/**
	 * Once the queue was sent, calls the app-state sync a cut first sync still owes, holding the run open for it up to `APP_STATE.holdMs`. The first
	 * sync leaves it to Baileys, whose `Syncing` state calls it. An account that owes nothing, the already paired one included, reads nothing here.
	 */
	#askAppState(run: Active, intake: Intake, now: number): void {
		const debt = intake.appStateDebt
		if (!debt || run.trigger === 'pairing') return
		if (!intake.appStateKeys) {
			run.appState = { state: 'notAsked', result: 'noKeys' } // the phone's key share usually arrives with the queue; this run spends no try
			return
		}
		if (run.startedAt + this.#timingOf(run).deadlineMs - now < APP_STATE.holdMs) {
			run.appState = { state: 'notAsked', result: 'late' }
			return
		}
		run.appState = { state: 'pending', startedAt: now }
		run.holds.push({ name: 'appState', startedAt: now, boundMs: APP_STATE.holdMs })
		void this.#resyncAppState(run, intake, debt, now)
	}

	async #resyncAppState(run: Active, intake: Intake, debt: AppStateDebt, startedAt: number): Promise<void> {
		const failed = await intake.resyncAppState(debt).then(
			() => false,
			() => true, // a refusal, a closed socket, or a creds write that failed
		)
		if (run.stage.phase === 'done') return // the run ended first and reports it `cut`
		run.appState = { state: 'settled', failed, ms: Date.now() - startedAt }
		run.holds = run.holds.filter((hold) => hold.name !== 'appState')
		this.#evaluate()
	}

	/** What the run reports about the app-state sync it started owing, after the final flush, and the one place the debt is cleared. Absent when nothing was owed. */
	#settleAppState(run: Active, intake: Intake | undefined, now: number): AppStateReport | undefined {
		const debt = intake?.appStateDebt
		if (!intake || !debt) return undefined
		let synced = false
		try {
			synced = intake.settleAppState(debt)
		} catch {} // the run's own write of `sync_state` reports the database; the next run settles it
		const call = run.appState
		const ms = call?.state === 'settled' ? call.ms : call?.state === 'pending' ? now - call.startedAt : undefined
		const result = synced ? 'synced' : !call ? 'owed' : call.state === 'notAsked' ? call.result : call.state === 'pending' ? 'cut' : call.failed ? 'failed' : 'incomplete'
		return { result, triesLeft: debt.triesLeft, ...(ms === undefined ? {} : { ms }) }
	}

	/** What the run reports about its group query, and the one record of the attempt, after the final flush has stored any answer. */
	#settleGroups(run: Active, now: number): GroupFetchReport | undefined {
		const query = run.groups
		if (!query) return undefined
		if (query.state === 'notAsked') return query.report // no attempt, so the next run asks
		const report = query.state === 'settled' ? query.report : { why: query.why, result: 'cut' as const, ms: now - query.startedAt }
		try {
			this.#deps.groups.record(query.startedAt, report)
		} catch {} // the run's own write of `sync_state` reports the database; an unrecorded attempt is asked again
		return report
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
		const groupFetch = this.#settleGroups(run, now)
		const appState = this.#settleAppState(run, intake, now)
		const counters = { ...(intake?.totals ?? EMPTY_COUNTERS), rowsWritten: this.#meter.written - run.rowsAtStart, rowsRead: this.#deps.sql.counts.read - run.readsAtStart }
		const historyLost = drain ? drain.history.chunks - drain.history.sets : 0 // each notification Baileys processes emits at most one set, after its download
		let recorded: RunEnd = end.kind === 'stopped' && historyLost > 0 ? { ...end, historyLost } : end
		let next = this.#next(redacted(recorded), now, counters.newestMessageAt)
		try {
			this.#write(next)
		} catch (err) {
			recorded = internal(err)
			next = this.#next(redacted(recorded), now, null, run.before)
			this.#keep(next)
		}
		const durationMs = now - run.startedAt
		const ended = recorded.kind === 'stopped' ? recorded.stop : undefined
		log(syncLine(this.#deps.account, this.#line({ trigger: run.trigger, run: next.lastOutcome, durationMs, state: next, counters, ended, lateMs: run.lateMs, drain, groupFetch, appState })))
		const report: RunReport =
			recorded.kind === 'stopped'
				? { ok: true, result: { outcome: next.lastOutcome === 'ok' ? 'ok' : 'partial', ended: recorded.stop, joined: false, messagesStored: counters.messagesStored, newestMessageAt: counters.newestMessageAt, nextSyncAt: next.nextSyncAt, durationMs, counters, ...(groupFetch ? { groupFetch } : {}) } }
				: { ok: false, failure: failureOf(recorded, now) }
		const ok = report.ok && report.result.outcome === 'ok'
		if (!ok) this.#commandOkAt = undefined
		else if (run.trigger === 'command') this.#commandOkAt = now
		this.#active = undefined // before the schedule is set, which a run in flight leaves to itself
		await this.ensureScheduled()
		run.result.resolve(report)
	}
}
