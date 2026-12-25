import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { BudgetMeter, DEFAULT_ROWS_BUDGET, limitOf, nextAttemptAfterBudget, rowsBudget, secondsToReset, utcDay } from '../src/wa/budget'
import { DEFAULT_INTERVAL_MINUTES, syncInterval } from '../src/wa/sync-interval'
import { judge, SYNC_TIMING } from '../src/wa/sync-run'
import type { OpenPhase, Signals } from '../src/wa/sync-run'
import { alarmAt, applyRun, backoffMs, INITIAL_SYNC_STATE, startRun, SyncStateStore } from '../src/wa/sync-state'
import type { RecordedEnd, SyncState } from '../src/wa/sync-state'
import { withStore } from './helpers'

const withVars = (vars: Record<string, unknown>): Env => ({ ...env, ...vars })
const MIN = 60_000
const NOW = Date.UTC(2026, 11, 14, 10, 0, 0)
const facts = { now: NOW, intervalMs: 15 * MIN, quiet: null, newestMessageAt: null as number | null, budget: { day: '2026-12-14', rows: 123 } }
const apply = (end: RecordedEnd, prev: SyncState = INITIAL_SYNC_STATE, over: Partial<typeof facts> = {}) => applyRun(prev, end, { ...facts, ...over })

describe('the settings', () => {
	it.each([
		['15', 15 * MIN, false],
		['1', MIN, false],
		['1440', 1440 * MIN, false],
		['0', 15 * MIN, true],
		['1441', 15 * MIN, true],
		['soon', 15 * MIN, true],
		['', 15 * MIN, true],
		[' 5', 15 * MIN, true],
		['5.5', 15 * MIN, true],
		[7, 15 * MIN, true],
		[undefined, 15 * MIN, false],
	])('reads the interval %j as %i ms (fallback %j)', (raw, ms, fallback) => {
		expect(syncInterval(withVars({ SYNC_INTERVAL_MINUTES: raw }))).toEqual({ ms, fallback })
		expect(DEFAULT_INTERVAL_MINUTES).toBe(15)
	})

	it.each([
		['70000', 70_000, false],
		['2001', 2_001, false],
		['100000', 100_000, false],
		['2000', DEFAULT_ROWS_BUDGET, true],
		['100001', DEFAULT_ROWS_BUDGET, true],
		['lots', DEFAULT_ROWS_BUDGET, true],
		[5000, DEFAULT_ROWS_BUDGET, true],
		[undefined, DEFAULT_ROWS_BUDGET, false],
	])('reads the budget %j as %i (fallback %j)', (raw, limit, fallback) => {
		expect(rowsBudget(withVars({ ROWS_BUDGET: raw }))).toEqual({ limit, fallback })
	})

	it.each([
		['100000', 100_000, 100_000],
		['85000', 85_000, 85_000],
		['80000', 80_000, 80_000],
		['75000', 80_000, 75_000],
		['17500', 27_500, 17_500], // 70,000 shared by four accounts
		['2500', 12_500, 2_500],
		['lots', 80_000, DEFAULT_ROWS_BUDGET],
		[undefined, 80_000, DEFAULT_ROWS_BUDGET],
	])('gives a first sync with the budget %j a limit of %i, and every other run %i', (raw, pairing, other) => {
		const budget = rowsBudget(withVars({ ROWS_BUDGET: raw }))
		expect([limitOf(budget, 'pairing'), limitOf(budget, 'alarm'), limitOf(budget, 'command')]).toEqual([pairing, other, other])
	})
})

describe('the day', () => {
	it('is the UTC date, and the allowance resets at its midnight', () => {
		expect(utcDay(Date.UTC(2026, 11, 14, 23, 59, 59))).toBe('2026-12-14')
		expect(utcDay(Date.UTC(2026, 11, 15, 0, 0, 0))).toBe('2026-12-15')
		expect(secondsToReset(Date.UTC(2026, 11, 14, 23, 59, 0))).toBe(60)
		expect(secondsToReset(Date.UTC(2026, 11, 14, 23, 59, 59, 500))).toBe(1) // rounded up
		expect(secondsToReset(Date.UTC(2026, 11, 15, 0, 0, 0))).toBe(86_400) // at midnight the next one is a day away, never zero or negative
		expect(nextAttemptAfterBudget(Date.UTC(2026, 11, 14, 23, 0, 0))).toBe(Date.UTC(2026, 11, 15, 0, 5, 0))
	})
})

describe('BudgetMeter', () => {
	it('charges every row `Sql` counted since its last mark, and starts a new day at 0', () =>
		withStore((_store, sql) => {
			sql.run('CREATE TABLE IF NOT EXISTS t (a)')
			const meter = new BudgetMeter(sql, { day: '2026-12-14', rows: 100 }, NOW)
			expect(meter.charge(NOW)).toEqual({ day: '2026-12-14', rows: 100 })
			const before = sql.counts
			sql.run('INSERT INTO t VALUES (1), (2), (3)')
			sql.fts('INSERT INTO t VALUES (4)') // one row and the allowance of 2
			const wrote = sql.counts.written - before.written + sql.counts.ftsAllowance - before.ftsAllowance
			expect(wrote).toBe(3 + 1 + 2)
			const charged = meter.charge(NOW + 1)
			expect(charged.rows).toBe(100 + wrote)
			expect(meter.unsaved()).toBe(wrote)
			meter.saved()
			expect(meter.unsaved()).toBe(0)
			sql.run('INSERT INTO t VALUES (5)')
			expect(meter.charge(NOW + 2).rows).toBe(100 + wrote + 1)
			expect(meter.charge(Date.UTC(2026, 11, 15, 0, 0, 1))).toEqual({ day: '2026-12-15', rows: 0 })
			expect(meter.unsaved()).toBe(0)
			sql.run('INSERT INTO t VALUES (6)')
			expect(meter.charge(Date.UTC(2026, 11, 15, 0, 0, 2)).rows).toBe(1)
		}))

	it('takes today as the day of a fresh account', () =>
		withStore((_store, sql) => {
			expect(new BudgetMeter(sql, { day: null, rows: 0 }, NOW).charge(NOW)).toEqual({ day: '2026-12-14', rows: 0 })
		}))
})

describe('the outcome of a run, and the alarm after it (PLAN.md, "State")', () => {
	const failing: SyncState = { ...INITIAL_SYNC_STATE, consecutiveFailures: 2, lastSuccessAt: 5 }

	it('ok, drained or quiet: success time, failures reset, one interval', () => {
		for (const stop of ['drained', 'quiet'] as const) {
			const next = apply({ kind: 'stopped', stop }, { ...failing, lastError: { code: 'upstream', message: 'x' } }, { newestMessageAt: NOW - 10 })
			expect(next).toMatchObject({ lastOutcome: 'ok', lastError: null, lastSuccessAt: NOW, lastAttemptAt: NOW, consecutiveFailures: 0, nextSyncAt: NOW + 15 * MIN, running: null, newestMessageAt: NOW - 10, budgetDay: '2026-12-14', budgetRows: 123 })
		}
	})

	it('partial at the deadline: failures and success time unchanged, one interval', () => {
		expect(apply({ kind: 'stopped', stop: 'deadline' }, failing)).toMatchObject({ lastOutcome: 'partial', lastError: null, consecutiveFailures: 2, lastSuccessAt: 5, nextSyncAt: NOW + 15 * MIN })
	})

	it('partial when a history chunk was lost: drained or quiet keeps the success time, resets failures and backs off nothing; the deadline says why too', () => {
		const lost = { code: 'upstream', message: '2 history chunk(s) WhatsApp sent never arrived, and that history is lost' }
		for (const stop of ['drained', 'quiet'] as const) {
			expect(apply({ kind: 'stopped', stop, historyLost: 2 }, failing)).toMatchObject({ lastOutcome: 'partial', lastError: lost, lastSuccessAt: NOW, consecutiveFailures: 0, nextSyncAt: NOW + 15 * MIN })
		}
		expect(apply({ kind: 'stopped', stop: 'deadline', historyLost: 2 }, failing)).toMatchObject({ lastOutcome: 'partial', lastError: lost, consecutiveFailures: 2, lastSuccessAt: 5, nextSyncAt: NOW + 15 * MIN })
		expect(apply({ kind: 'stopped', stop: 'budget', historyLost: 2 }, failing)).toMatchObject({ lastError: { code: 'budget' }, nextSyncAt: Date.UTC(2026, 11, 15, 0, 5, 0) })
	})

	it('partial when it read past its bound: the error says so and any history lost, failures unchanged, the next attempt after the reset', () => {
		const message = 'the run read more rows than a run may and stopped itself, to keep the day\'s read allowance'
		expect(apply({ kind: 'stopped', stop: 'reads' }, failing)).toMatchObject({ lastOutcome: 'partial', lastError: { code: 'budget', message }, consecutiveFailures: 2, lastSuccessAt: 5, nextSyncAt: Date.UTC(2026, 11, 15, 0, 5, 0) })
		expect(apply({ kind: 'stopped', stop: 'reads', historyLost: 2 }, failing)).toMatchObject({ lastError: { code: 'budget', message: `${message}; 2 history chunk(s) WhatsApp sent never arrived, and that history is lost` } })
	})

	it('partial at the budget: the next attempt is 00:05 UTC of the next day', () => {
		expect(apply({ kind: 'stopped', stop: 'budget' }, failing)).toMatchObject({ lastOutcome: 'partial', lastError: { code: 'budget' }, consecutiveFailures: 2, nextSyncAt: Date.UTC(2026, 11, 15, 0, 5, 0) })
	})

	it('failed: one more failure, and a backoff that doubles', () => {
		expect(apply({ kind: 'failed', code: 'timeout', message: 'slow' })).toMatchObject({ lastOutcome: 'failed', lastError: { code: 'timeout', message: 'slow' }, consecutiveFailures: 1, nextSyncAt: NOW + 15 * MIN })
		expect(apply({ kind: 'failed', code: 'upstream', message: 'x' }, failing)).toMatchObject({ consecutiveFailures: 3, nextSyncAt: NOW + 60 * MIN })
	})

	it('revoked: failed with no alarm, failures unchanged', () => {
		expect(apply({ kind: 'revoked', message: 'logged out' }, failing)).toMatchObject({ lastOutcome: 'failed', lastError: { code: 'revoked' }, consecutiveFailures: 2, nextSyncAt: null })
	})

	it('cancelled: no alarm, failures unchanged', () => {
		expect(apply({ kind: 'cancelled', message: 'logout' }, failing)).toMatchObject({ lastOutcome: 'cancelled', consecutiveFailures: 2, nextSyncAt: null })
	})

	it('skipped for the budget: 00:05 UTC, failures unchanged, and nothing new when the same skip is already recorded', () => {
		const skipped = apply({ kind: 'skipped', message: 'spent' }, failing)
		expect(skipped).toMatchObject({ lastOutcome: 'skipped', lastError: { code: 'budget', message: 'spent' }, consecutiveFailures: 2, nextSyncAt: Date.UTC(2026, 11, 15, 0, 5, 0) })
		expect(apply({ kind: 'skipped', message: 'spent again' }, skipped, { now: NOW + MIN, budget: { day: '2026-12-14', rows: 999 } })).toEqual(skipped)
		expect(apply({ kind: 'skipped', message: 'next day' }, skipped, { now: NOW + 86_400_000 })).toMatchObject({ lastError: { message: 'next day' }, nextSyncAt: Date.UTC(2026, 11, 16, 0, 5, 0) })
	})

	it('interrupted: one more failure and one more interrupted run, which is never reset, and the attempt time stays', () => {
		const prev: SyncState = { ...failing, interruptedRuns: 4, lastAttemptAt: 77, running: { since: 77, trigger: 'alarm' } }
		expect(apply({ kind: 'interrupted' }, prev)).toMatchObject({ lastOutcome: 'interrupted', lastError: { code: 'interrupted' }, consecutiveFailures: 3, interruptedRuns: 5, lastAttemptAt: 77, running: null, nextSyncAt: NOW + 60 * MIN })
		expect(apply({ kind: 'stopped', stop: 'drained' }, { ...prev, consecutiveFailures: 0 }).interruptedRuns).toBe(4)
	})

	it('keeps the newest message time it has seen', () => {
		expect(apply({ kind: 'stopped', stop: 'drained' }, { ...INITIAL_SYNC_STATE, newestMessageAt: 900 }, { newestMessageAt: 400 }).newestMessageAt).toBe(900)
		expect(apply({ kind: 'stopped', stop: 'drained' }).newestMessageAt).toBeNull()
	})

	it('marks the start of a run and nothing else', () => {
		expect(startRun(failing, 'command', 55)).toEqual({ ...failing, lastAttemptAt: 55, running: { since: 55, trigger: 'command' } })
	})

	it.each([
		[15 * MIN, 1, 15 * MIN],
		[15 * MIN, 2, 30 * MIN],
		[15 * MIN, 5, 240 * MIN],
		[15 * MIN, 6, 360 * MIN], // capped at 6 hours
		[15 * MIN, 5_000, 360 * MIN], // 2 ** 4999 is Infinity, and the cap still holds
		[24 * 60 * MIN, 3, 24 * 60 * MIN], // a longer interval is its own cap
		[15 * MIN, 0, 15 * MIN],
	])('waits %i ms after failure number %i for %i ms', (interval, failures, wait) => {
		expect(backoffMs(interval, failures)).toBe(wait)
	})
})

describe('the alarm time', () => {
	it('is next_sync_at while that is ahead, one interval for a state with none, and never at or before now', () => {
		expect(alarmAt({ ...INITIAL_SYNC_STATE, nextSyncAt: NOW + 1 }, NOW, 15 * MIN, null)).toBe(NOW + 1)
		expect(alarmAt(INITIAL_SYNC_STATE, NOW, 15 * MIN, null)).toBe(NOW + 15 * MIN)
		expect(alarmAt({ ...INITIAL_SYNC_STATE, nextSyncAt: NOW }, NOW, 15 * MIN, null)).toBe(NOW + 15 * MIN)
		expect(alarmAt({ ...INITIAL_SYNC_STATE, nextSyncAt: NOW - 5, consecutiveFailures: 3 }, NOW, 15 * MIN, null)).toBe(NOW + 60 * MIN) // backs off as a failed run would
	})
})

describe('SyncStateStore', () => {
	it('starts with the initial state, writes no row to read it, and round-trips every field', () =>
		withStore((_store, sql) => {
			const store = new SyncStateStore(sql)
			expect(store.load()).toEqual(INITIAL_SYNC_STATE)
			const full: SyncState = { lastSuccessAt: 1, lastAttemptAt: 2, lastOutcome: 'partial', lastError: { code: 'budget', message: 'm' }, consecutiveFailures: 3, interruptedRuns: 4, running: { since: 5, trigger: 'alarm' }, nextSyncAt: 6, newestMessageAt: 7, budgetDay: '2026-12-14', budgetRows: 8 }
			store.save(full)
			expect(store.load()).toEqual(full)
			store.save({ ...full, running: { since: 5, trigger: 'pairing' } })
			expect(store.load().running).toEqual({ since: 5, trigger: 'command' }) // a first sync is stored as a value the previous version reads
			store.save(INITIAL_SYNC_STATE)
			expect(store.load()).toEqual(INITIAL_SYNC_STATE)
			expect(sql.all('SELECT count(*) AS n FROM sync_state')).toEqual([{ n: 1 }]) // one row, however often it is saved
		}))

	it('writes nothing when the row would not change', () =>
		withStore((_store, sql) => {
			const store = new SyncStateStore(sql)
			const state: SyncState = { ...INITIAL_SYNC_STATE, nextSyncAt: 6 }
			const counted = () => sql.counts.written
			const before = counted()
			store.save(state)
			const once = counted()
			store.save({ ...state })
			const fresh = new SyncStateStore(sql)
			fresh.save(fresh.load()) // nor a row as it was read
			expect(counted()).toBe(once)
			expect(once).toBeGreaterThan(before)
		}))

	it('reads a damaged row as the initial state, so it cannot stop the schedule', () =>
		withStore((_store, sql) => {
			const store = new SyncStateStore(sql)
			sql.run("INSERT INTO sync_state (id, last_outcome, last_error_code) VALUES (1, 'exploded', NULL)")
			expect(store.load()).toEqual(INITIAL_SYNC_STATE)
		}))

	it('reads an error code with no message as an empty message', () =>
		withStore((_store, sql) => {
			const store = new SyncStateStore(sql)
			sql.run("INSERT INTO sync_state (id, last_error_code) VALUES (1, 'budget')")
			expect(store.load().lastError).toEqual({ code: 'budget', message: '' })
		}))
})

describe('the done rule', () => {
	const T = SYNC_TIMING
	const at = (phase: OpenPhase, over: Partial<Signals>) => judge(phase, { now: 10_000, startedAt: 10_000, activityAt: 10_000, buffering: false, holds: [], awaitingHistory: false, budgetSpent: false, readsSpent: false, ...over }, T)

	it('waits the longer quiet time before the flag, and looks again one poll later in every phase', () => {
		expect(at('draining', { now: 10_000 + T.quietWithoutFlagMs - 1 })).toEqual({ done: false, recheckAt: 10_000 + T.quietWithoutFlagMs - 1 + T.pollMs })
		expect(at('draining', { now: 10_000 + T.quietWithoutFlagMs })).toEqual({ done: true, stop: 'quiet' })
		expect(at('draining', { now: 10_000 + T.quietWithoutFlagMs, buffering: true })).toEqual({ done: false, recheckAt: 10_000 + T.quietWithoutFlagMs + T.pollMs })
		expect(at('draining', {})).toEqual({ done: false, recheckAt: 10_000 + T.pollMs })
		expect(T.quietWithoutFlagMs).toBeGreaterThan(T.quietMs)
	})

	it('is done when the flag arrived, Baileys is not buffering, and the quiet time has passed', () => {
		expect(at('settling', { now: 10_000 + T.quietMs })).toEqual({ done: true, stop: 'drained' })
		expect(at('settling', { now: 10_000 + T.quietMs - 1 })).toEqual({ done: false, recheckAt: 10_000 + T.quietMs - 1 + T.pollMs })
	})

	it('counts the quiet time from the last activity', () => {
		expect(at('settling', { now: 14_000, activityAt: 13_000 })).toEqual({ done: false, recheckAt: 14_000 + T.pollMs })
		expect(at('settling', { now: 13_000 + T.quietMs, activityAt: 13_000 })).toEqual({ done: true, stop: 'drained' })
	})

	it('is not done while Baileys buffers, and looks again soon', () => {
		expect(at('settling', { now: 10_000 + 20_000, activityAt: 10_000, buffering: true })).toEqual({ done: false, recheckAt: 10_000 + 20_000 + T.pollMs })
	})

	it('is not done while a hold is inside its bound, however quiet; after the bound, or at the deadline, it is', () => {
		const hold = { name: 'groups', startedAt: 10_000, boundMs: 10_000 } as const
		expect(at('settling', { now: 10_000 + T.quietMs, holds: [hold] })).toEqual({ done: false, recheckAt: 10_000 + T.quietMs + T.pollMs })
		expect(at('draining', { now: 10_000 + T.quietWithoutFlagMs, holds: [hold] })).toEqual({ done: false, recheckAt: 10_000 + T.quietWithoutFlagMs + T.pollMs })
		expect(at('settling', { now: 20_000 - 1, holds: [hold] })).toEqual({ done: false, recheckAt: 20_000 - 1 + T.pollMs })
		expect(at('settling', { now: 20_000, holds: [hold] })).toEqual({ done: true, stop: 'drained' })
		expect(at('settling', { now: 10_000 + T.deadlineMs, holds: [{ ...hold, boundMs: 10 * T.deadlineMs }] })).toEqual({ done: true, stop: 'deadline' })
	})

	it('ends at the deadline, buffering or not, flag or not', () => {
		const now = 10_000 + T.deadlineMs
		expect(at('settling', { now, buffering: true })).toEqual({ done: true, stop: 'deadline' })
		expect(at('draining', { now, buffering: true })).toEqual({ done: true, stop: 'deadline' })
	})

	it('prefers draining to the deadline when both hold, and never waits past the deadline for quiet', () => {
		expect(at('settling', { now: 10_000 + T.deadlineMs, activityAt: 10_000 })).toEqual({ done: true, stop: 'drained' })
		expect(at('settling', { now: 10_000 + T.deadlineMs - 100, activityAt: 10_000 + T.deadlineMs - 100 })).toEqual({ done: false, recheckAt: 10_000 + T.deadlineMs })
	})

	it('does not call a first sync done while it waits for its history, but the deadline and the budget still end it', () => {
		expect(at('settling', { now: 10_000 + T.quietMs, awaitingHistory: true })).toEqual({ done: false, recheckAt: 10_000 + T.quietMs + T.pollMs })
		expect(at('draining', { now: 10_000 + T.quietWithoutFlagMs, awaitingHistory: true })).toEqual({ done: false, recheckAt: 10_000 + T.quietWithoutFlagMs + T.pollMs })
		expect(at('settling', { now: 10_000 + T.deadlineMs, awaitingHistory: true })).toEqual({ done: true, stop: 'deadline' })
		expect(at('settling', { now: 10_000 + T.quietMs, awaitingHistory: true, budgetSpent: true })).toEqual({ done: true, stop: 'budget' })
		expect(T.firstDeadlineMs).toBeGreaterThan(120_000) // Baileys calls RECENT paused after 120 s without a chunk
	})

	it('stops for the budget first of all', () => {
		expect(at('draining', { budgetSpent: true })).toEqual({ done: true, stop: 'budget' })
		expect(at('settling', { now: 10_000 + T.quietMs, budgetSpent: true })).toEqual({ done: true, stop: 'budget' })
	})

	it('stops for its reads past their bound, after the budget, whatever holds or history it waits for', () => {
		expect(at('draining', { readsSpent: true, buffering: true, awaitingHistory: true, holds: [{ name: 'history', startedAt: 10_000, boundMs: T.historyHoldMs }] })).toEqual({ done: true, stop: 'reads' })
		expect(at('settling', { readsSpent: true, budgetSpent: true })).toEqual({ done: true, stop: 'budget' })
	})
})
