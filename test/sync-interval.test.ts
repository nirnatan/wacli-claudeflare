import { abortAllDurableObjects } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PAGES_CALLER } from '../src/scopes'
import { nextAttemptAfterBudget } from '../src/wa/budget'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import type { SyncState } from '../src/wa/sync-state'
import { captureLogs, seedPaired } from './helpers'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'
import { post, readPage, signIn, ui } from './ui-helpers'

const MIN = 60_000
const DEFAULT = 15 * MIN

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const choose = (h: Harness, minutes: unknown) => h.account.execute('sync.interval', { minutes }, PAGES_CALLER)
const stored = (h: Harness) => h.sql.all<{ interval_minutes: number }>('SELECT interval_minutes FROM sync_settings').map((row) => row.interval_minutes)
const written = (h: Harness) => h.account.sql.counts.written
const seeded = (state: Partial<SyncState>) => ({ seed: (sql: Parameters<NonNullable<NonNullable<Parameters<typeof inAccount>[2]>['seed']>>[0]) => new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, ...state }) })

describe('the interval the owner chooses', () => {
	it('is the deploy setting until one is chosen', () =>
		inAccount('interval-default', async (h) => {
			expect(h.account.sync.status()).toMatchObject({ intervalMinutes: 15, chosenIntervalMinutes: null, defaultIntervalMinutes: 15 })
			expect(stored(h)).toEqual([])
		}))

	it('wins over the deploy setting, and survives a restart of the object', async () => {
		await inAccount('interval-restart', async (h) => {
			expect(await choose(h, 45)).toEqual({ ok: true, value: { minutes: 45 } })
		})
		vi.useRealTimers()
		await abortAllDurableObjects()
		await inAccount(
			'interval-restart',
			async (h) => expect(h.account.sync.status()).toMatchObject({ intervalMinutes: 45, chosenIntervalMinutes: 45, defaultIntervalMinutes: 15 }),
			{ paired: false },
		)
	})

	it('returns to the deploy setting when cleared, and the next sync follows', () =>
		inAccount('interval-clear', async (h) => {
			await choose(h, 60)
			await choose(h, null)
			expect(stored(h)).toEqual([])
			expect(h.account.sync.status()).toMatchObject({ intervalMinutes: 15, chosenIntervalMinutes: null })
			expect(h.state().nextSyncAt).toBe(Date.now() + DEFAULT)
		}))

	it.each([
		['shorter', 5],
		['longer', 120],
	])('moves the next sync and its alarm at once when it gets %s', (_which, minutes) =>
		inAccount(`interval-retime-${minutes}`, async (h) => {
			await choose(h, minutes)
			expect(h.state().nextSyncAt).toBe(Date.now() + minutes * MIN)
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
			expect(h.account.sync.status().nextSyncAt).toBe(h.state().nextSyncAt)
		}))

	it('keeps the backoff of the failures in a row', () =>
		inAccount('interval-backoff', async (h) => {
			await choose(h, 5)
			expect(h.state().nextSyncAt).toBe(Date.now() + 4 * 5 * MIN)
		}, seeded({ consecutiveFailures: 3, lastOutcome: 'failed', lastError: { code: 'upstream', message: 'x' }, nextSyncAt: Date.now() + 60 * MIN })))

	it('leaves a wait for the day\'s budget where it is', () => {
		const spentAt = Date.now()
		const due = nextAttemptAfterBudget(spentAt)
		return inAccount('interval-budget', async (h) => {
			await choose(h, 1)
			expect(h.state().nextSyncAt).toBe(due)
			expect(await h.storage.getAlarm()).toBe(due)
		}, seeded({ lastAttemptAt: spentAt, lastOutcome: 'skipped', lastError: { code: 'budget', message: 'spent' }, nextSyncAt: due }))
	})

	it('is read by a run in flight when that run ends', () =>
		inAccount('interval-in-flight', async (h) => {
			captureLogs()
			const before = h.state().nextSyncAt
			const { run } = await startRun(h)
			await openQueue(h)
			await choose(h, 120)
			expect(h.state().nextSyncAt).toBe(before)
			h.wa.last.queueSent()
			await settle(5_000)
			await run
			expect(h.state().nextSyncAt).toBe(h.state().lastAttemptAt! + 120 * MIN)
		}))

	it('does not move the next sync when the value in force does not change', () =>
		inAccount('interval-same', async (h) => {
			const due = h.state().nextSyncAt
			await settle(MIN)
			await choose(h, 15) // the default, now stored as a choice
			await choose(h, 15)
			await choose(h, null)
			expect(h.state().nextSyncAt).toBe(due)
		}))

	it('writes one row for the choice and two for the retiming, and none for a choice already made', () =>
		inAccount('interval-rows', async (h) => {
			await choose(h, null)
			const start = written(h)
			await choose(h, null)
			expect(written(h) - start).toBe(0)
			await choose(h, 30)
			const changed = written(h) - start
			expect(changed).toBe(3) // sync_settings, sync_state, the alarm
			await choose(h, 30)
			expect(written(h) - start).toBe(changed)
		}))

	it('falls back to the deploy setting for a stored value that is not a whole number', () =>
		inAccount('interval-damaged', async (h) => expect(h.account.sync.status()).toMatchObject({ intervalMinutes: 15, chosenIntervalMinutes: null }), {
			seed: (sql) => {
				sql.run('CREATE TABLE IF NOT EXISTS sync_settings (id INTEGER PRIMARY KEY, interval_minutes INTEGER NOT NULL, changed_at INTEGER NOT NULL)')
				sql.run('INSERT OR REPLACE INTO sync_settings VALUES (1, 1.5, 1)')
			},
		}))

	it.each([0, 1441, 1.5, '30', Number.NaN, undefined])('refuses %s and stores nothing', (minutes) =>
		inAccount('interval-refused', async (h) => {
			const due = h.state().nextSyncAt
			expect(await choose(h, minutes)).toMatchObject({ ok: false, code: 'params' })
			expect(stored(h)).toEqual([])
			expect(h.state().nextSyncAt).toBe(due)
		}))

	it.each([1, 1440])('takes %i minutes', (minutes) =>
		inAccount(`interval-edge-${minutes}`, async (h) => expect(await choose(h, minutes)).toMatchObject({ ok: true })))
})

describe('the interval form', () => {
	const path = '/ui/accounts/interval-page/interval'
	const card = async (cookie: string) => (await readPage(await ui('/ui/accounts/interval-page', { cookie }))).text

	it('shows the stored value, saves what is posted, and returns to the default when posted empty', async () => {
		await seedPaired('interval-page')
		const cookie = await signIn()
		expect(await card(cookie)).toContain('name="minutes" min="1" max="1440" value="" placeholder="15"')

		const saved = await post(path, cookie, { minutes: '45' })
		expect([saved.status, saved.headers.get('Location')]).toEqual([303, '/ui/accounts/interval-page'])
		expect(await card(cookie)).toContain('value="45" placeholder="15"')
		expect(await card(cookie)).toContain('every 45 minutes.')

		await post(path, cookie, { minutes: '' })
		expect(await card(cookie)).toContain('value="" placeholder="15"')
		expect(await card(cookie)).toContain('every 15 minutes.')
	})

	it.each([{ minutes: '0' }, { minutes: 'soon' }, { minutes: '1.5' }, {} as Record<string, string>])('refuses %j and keeps the value', async (form) => {
		await seedPaired('interval-page')
		const cookie = await signIn()
		await post(path, cookie, { minutes: '45' })
		expect((await post(path, cookie, form)).status).toBe(400)
		expect(await card(cookie)).toContain('value="45"')
	})

	it('is refused to a browser that is not signed in, and from another site', async () => {
		await seedPaired('interval-page')
		const cookie = await signIn()
		await post(path, cookie, { minutes: '' })
		expect((await post(path, undefined, { minutes: '45' })).status).toBe(401)
		expect((await ui(path, { method: 'POST', cookie, form: { minutes: '45' }, site: 'cross-site', origin: 'https://evil.test' })).status).toBe(403)
		expect(await card(cookie)).toContain('value="" placeholder="15"')
	})
})
