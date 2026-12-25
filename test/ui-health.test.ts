import { describe, expect, it } from 'vitest'
import { accountPage } from '../src/ui/views'
import type { SyncStatus } from '../src/wa/sync'
import { JID } from './helpers'

const T = Date.UTC(2026, 11, 14, 9, 30)
const IDLE: SyncStatus = {
	lastSuccessAt: null,
	lastAttemptAt: null,
	lastOutcome: null,
	lastError: null,
	consecutiveFailures: 0,
	interruptedRuns: 0,
	running: null,
	nextSyncAt: null,
	newestMessageAt: null,
	intervalMinutes: 15,
	chosenIntervalMinutes: null,
	defaultIntervalMinutes: 15,
	quietHours: null,
	asleep: false,
	budget: { day: '2026-12-14', rows: 0, limit: 70_000, left: 70_000 },
	databaseSize: 4_096,
}

const NO_PAGE_AUTH = { password: null, access: null }
const VIEW = { setBy: null, host: 'h.test' } as const

/** The sync card of a paired account's page, one line per paragraph and per tile, in page order. */
const health = (sync: Partial<SyncStatus>): string[] => {
	const page = accountPage('default', { state: { kind: 'paired', jid: JID, pairedAt: 1 }, sync: { ...IDLE, ...sync }, apiKeys: [], pickableChats: [], pageAuth: NO_PAGE_AUTH }, 'read-only', { mode: 'split' }, 'password', VIEW).text.replace(/<time[^>]*>(.*?)<\/time>/g, '$1')
	const section = /<h2>Sync<\/h2>(.*?)<\/section>/s.exec(page)?.[1] ?? ''
	return Array.from(section.matchAll(/<p( class="error")?>(.*?)<\/p>|<div class="stat( warn)?"><span class="k">(.*?)<\/span><span class="v">(.*?)<\/span><span class="s">(.*?)<\/span>/gs), ([, warnLine, text, warnTile, label, value, sub]) =>
		text === undefined ? `${warnTile === undefined ? '' : 'WARN '}${label}: ${value} ${sub}` : `${warnLine === undefined ? '' : 'WARN '}${text}`)
}

describe('the sync section of the account page', () => {
	it('says what a fresh account has: no run yet, nothing scheduled, the day\'s rows, the database and no message', () => {
		expect(health({})).toEqual([
			'No sync has run yet.',
			'Next sync: not scheduled, every 15 minutes.',
			'Rows written today: 0 of 70,000 (0%)',
			'Database: 4 kB of 1 GB (0%)',
			'Newest message: None stored in the store',
		])
	})

	it('renders what an object still on the previous version sends during a deploy', () => {
		const old = { ...IDLE, chosenIntervalMinutes: undefined, defaultIntervalMinutes: undefined, quietHours: undefined, asleep: undefined } as unknown as SyncStatus
		const page = accountPage('default', { state: { kind: 'paired', jid: JID, pairedAt: 1 }, sync: old, apiKeys: [], pickableChats: [], pageAuth: NO_PAGE_AUTH }, 'read-only', { mode: 'split' }, 'password', VIEW).text.replace(/<script>.*<\/script>/s, '')
		expect(page).toContain('Leave it empty for the default, 15 minutes.')
		expect(page).not.toMatch(/undefined|Sleeps,|Asleep now/)
	})

	it('names the last outcome, when it ended and its error code, never its message, and warns of failures in a row', () => {
		const lines = health({
			lastAttemptAt: T,
			lastOutcome: 'failed',
			lastError: { code: 'upstream', message: 'a message with +15550001111 in it' },
			consecutiveFailures: 3,
			nextSyncAt: T + 900_000,
			newestMessageAt: T - 60_000,
		})
		expect(lines).toEqual([
			'Last sync: failed, ended 2026-12-14 09:30 UTC, error upstream.',
			'Next sync: 2026-12-14 09:45 UTC, every 15 minutes.',
			'WARN Consecutive failures: 3.',
			'Rows written today: 0 of 70,000 (0%)',
			'Database: 4 kB of 1 GB (0%)',
			'Newest message: 2026-12-14 09:29 UTC in the store',
		])
		expect(lines.join(' ')).not.toContain('5550001111')
	})

	it('says an interrupted run started, not ended, and counts interrupted runs without a warning', () => {
		expect(health({ lastAttemptAt: T, lastOutcome: 'interrupted', lastError: { code: 'interrupted', message: 'cut' }, interruptedRuns: 2 }).slice(0, 3)).toEqual([
			'Last sync: interrupted, started 2026-12-14 09:30 UTC, error interrupted.',
			'Next sync: not scheduled, every 15 minutes.',
			'Interrupted runs: 2.',
		])
	})

	it('says a run is in flight, and gives the last outcome no time, because the recorded one is this run\'s start', () => {
		expect(health({ lastAttemptAt: T, lastOutcome: 'ok', running: { since: T, trigger: 'alarm' } }).slice(0, 2)).toEqual([
			'A sync is running, since 2026-12-14 09:30 UTC.',
			'Last sync: ok.',
		])
	})

	it.each([
		['at 80% of the day\'s rows', { rows: 56_000, limit: 70_000, left: 14_000 }, 'Rows written today: 56,000 of 70,000 (80%)'],
		['above 80% of the day\'s rows', { rows: 56_001, limit: 70_000, left: 13_999 }, 'WARN Rows written today: 56,001 of 70,000 (80%)'],
	])('warns of the budget only %s', (_when, budget, line) => {
		expect(health({ budget: { day: '2026-12-14', ...budget } })).toContain(line)
	})

	it.each([
		['at 80% of the 1 GB cap', 800_000_000, 'Database: 800.0 MB of 1 GB (80%)'],
		['above 80% of the cap', 800_000_001, 'WARN Database: 800.0 MB of 1 GB (80%)'],
		['at the cap', 1_000_000_000, 'WARN Database: 1.00 GB of 1 GB (100%)'],
	])('warns of the database size only %s', (_when, databaseSize, line) => {
		expect(health({ databaseSize })).toContain(line)
	})

	it('is not on the page of an account that is not paired', () => {
		const page = accountPage('default', { state: { kind: 'unpaired' }, sync: IDLE, apiKeys: [], pickableChats: [], pageAuth: NO_PAGE_AUTH }, 'read-only', { mode: 'split' }, 'password', VIEW).text.replace(/<time[^>]*>(.*?)<\/time>/g, '$1')
		expect(page).not.toContain('<h2>Sync</h2>')
	})
})
