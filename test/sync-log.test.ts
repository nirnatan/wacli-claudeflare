import { describe, expect, it } from 'vitest'
import { alarmLine, syncLine } from '../src/log'
import type { SyncLogged } from '../src/log'
import { EMPTY_COUNTERS } from '../src/wa/sync'
import { captureLogs } from './helpers'
import { log } from '../src/log'

const logged = (over: Partial<SyncLogged> = {}): SyncLogged => ({ trigger: 'alarm', run: 'ok', durationMs: 1_200, ended: 'drained', counters: { ...EMPTY_COUNTERS, messagesStored: 3, rowsWritten: 40 }, consecutiveFailures: 0, budgetRows: 900, budgetLimit: 70_000, ...over })

describe('the sync line', () => {
	it('is flat: kind, trigger, run, timing, every counter and the budget, with no field a person could be in', () => {
		expect(syncLine('acct', logged())).toEqual({ kind: 'sync', trigger: 'alarm', account: 'acct', run: 'ok', durationMs: 1_200, ended: 'drained', ...EMPTY_COUNTERS, messagesStored: 3, rowsWritten: 40, consecutiveFailures: 0, budgetRows: 900, budgetLimit: 70_000, outcome: 'ok' })
	})

	it.each([
		['a run-level error comes first', logged({ run: 'failed', error: { code: 'timeout', message: 'slow' }, counters: { ...EMPTY_COUNTERS, failures: 2 }, firstFailure: 'x' }), 'timeout', 'error'],
		['a failure of ingest in an ok run', logged({ counters: { ...EMPTY_COUNTERS, failures: 1 }, firstFailure: 'cannot encode' }), 'ingest', 'error'],
		['a failure of ingest without its message', logged({ counters: { ...EMPTY_COUNTERS, failures: 1 } }), 'ingest', 'error'],
		['ingest beats a spent budget', logged({ run: 'partial', ended: 'budget', error: { code: 'budget', message: 'spent' }, counters: { ...EMPTY_COUNTERS, failures: 1 }, firstFailure: 'y' }), 'ingest', 'error'],
		['a spent budget', logged({ run: 'partial', ended: 'budget', error: { code: 'budget', message: 'spent' } }), 'budget', 'warn'],
		['a run that never drained', logged({ run: 'partial', ended: 'deadline' }), 'deadline', 'warn'],
		['a caller\'s conflict', logged({ run: 'skipped', ended: undefined, error: { code: 'conflict', message: 'not paired' } }), 'conflict', 'warn'],
		['a revoked device', logged({ run: 'failed', error: { code: 'revoked', message: 'logged out' } }), 'revoked', 'error'],
		['an interrupted run', logged({ run: 'interrupted', error: { code: 'interrupted', message: 'cut' } }), 'interrupted', 'error'],
		['an upstream failure', logged({ run: 'failed', error: { code: 'upstream', message: 'closed' } }), 'upstream', 'error'],
		['an internal one', logged({ run: 'failed', error: { code: 'internal', message: 'boom' } }), 'internal', 'error'],
	])('says %s', (_name, input, code, method) => {
		const lines = captureLogs()
		const line = syncLine('acct', input)
		expect(line).toMatchObject({ outcome: 'error', error: { code } })
		log(line)
		expect(lines.methods).toEqual([method])
	})

	it('carries the fallback flags only when they are set, and redacts a JID in the failure', () => {
		expect(syncLine('acct', logged({ budgetFallback: true, intervalFallback: true }))).toMatchObject({ budgetFallback: true, intervalFallback: true })
		expect(syncLine('acct', logged())).not.toHaveProperty('intervalFallback')
		const lines = captureLogs()
		log(syncLine('acct', logged({ counters: { ...EMPTY_COUNTERS, failures: 1 }, firstFailure: 'bad key for 15550001111@s.whatsapp.net' })))
		expect(JSON.stringify(lines)).not.toContain('15550001111')
	})
})

describe('the alarm line', () => {
	it('is ok with its lateness, or an internal error at error level', () => {
		expect(alarmLine('acct', { step: 'fire', durationMs: 5, lateMs: 300 })).toEqual({ kind: 'alarm', account: 'acct', step: 'fire', durationMs: 5, lateMs: 300, outcome: 'ok' })
		expect(alarmLine('acct', { step: 'schedule', durationMs: 1, error: { code: 'internal', message: 'x' } })).toEqual({ kind: 'alarm', account: 'acct', step: 'schedule', durationMs: 1, outcome: 'error', error: { code: 'internal', message: 'x' } })
	})
})
