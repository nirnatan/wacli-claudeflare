import { abortAllDurableObjects } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PAGES_CALLER } from '../src/scopes'
import { nextAttemptAfterBudget } from '../src/wa/budget'
import { awakeAt, isQuiet, zoneOf } from '../src/wa/quiet-hours'
import type { QuietHours } from '../src/wa/quiet-hours'
import { alarmAt, applyRun, INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import type { RecordedEnd, SyncState } from '../src/wa/sync-state'
import type { Sql } from '../src/db/sql'
import { captureLogs, seedPaired } from './helpers'
import { inAccount, openQueue, settle } from './sync-helpers'
import type { Harness } from './sync-helpers'
import { post, readPage, signIn, ui } from './ui-helpers'

const MIN = 60_000
const at = (iso: string): number => Date.parse(iso)
const hours = (sleep: string, wake: string, zone = 'UTC'): QuietHours => {
	const minute = (text: string): number => Number(text.slice(0, 2)) * 60 + Number(text.slice(3))
	return { sleepMinute: minute(sleep), wakeMinute: minute(wake), zone }
}

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe('the quiet window', () => {
	it.each([
		['a window in one day', hours('13:00', '15:00'), '2027-01-10T12:59:59Z', null],
		['its sleep time', hours('13:00', '15:00'), '2027-01-10T13:00:00Z', '2027-01-10T15:00:00Z'],
		['its last minute', hours('13:00', '15:00'), '2027-01-10T14:59:30Z', '2027-01-10T15:00:00Z'],
		['its wake time', hours('13:00', '15:00'), '2027-01-10T15:00:00Z', null],
		['a window over midnight, before it', hours('23:00', '07:00'), '2027-01-10T22:59:59Z', null],
		['at its sleep time', hours('23:00', '07:00'), '2027-01-10T23:00:00Z', '2027-01-11T07:00:00Z'],
		['after midnight', hours('23:00', '07:00'), '2027-01-11T03:10:00Z', '2027-01-11T07:00:00Z'],
		['at its wake time', hours('23:00', '07:00'), '2027-01-11T07:00:00Z', null],
		['a zone ahead of UTC', hours('23:00', '07:00', 'Asia/Jerusalem'), '2027-01-10T21:30:00Z', '2027-01-11T05:00:00Z'],
		['a zone 45 minutes off the hour', hours('23:00', '07:00', 'Asia/Kathmandu'), '2027-01-10T20:00:00Z', '2027-01-11T01:15:00Z'],
		['the night the clocks go forward, an hour short', hours('23:00', '07:00', 'Asia/Jerusalem'), '2027-03-25T21:30:00Z', '2027-03-26T04:00:00Z'],
		['a wake time the spring day skips: the night ends at the jump', hours('23:00', '02:30', 'Asia/Jerusalem'), '2027-03-25T22:00:00Z', '2027-03-26T00:00:00Z'],
		['the night the clocks go back, an hour long', hours('23:00', '07:00', 'Asia/Jerusalem'), '2027-10-30T20:30:00Z', '2027-10-31T05:00:00Z'],
		['a wake time in the repeated hour, first pass', hours('23:00', '01:30', 'Asia/Jerusalem'), '2027-10-30T22:00:00Z', '2027-10-30T22:30:00Z'],
		['the repeated hour reads as night again', hours('23:00', '01:30', 'Asia/Jerusalem'), '2027-10-30T23:00:00Z', '2027-10-30T23:30:00Z'],
		['between the two passes of the wake time', hours('23:00', '01:30', 'Asia/Jerusalem'), '2027-10-30T22:45:00Z', null],
	])('%s', (_what, quiet, when, wake) => {
		expect(isQuiet(quiet, at(when))).toBe(wake !== null)
		expect(awakeAt(quiet, at(when))).toBe(at(wake ?? when))
	})

	it.each([
		['2027-03-25T18:00:00Z', hours('23:00', '02:30', 'Asia/Jerusalem')],
		['2027-10-30T18:00:00Z', hours('01:30', '01:15', 'Asia/Jerusalem')],
	])('answers the first minute awake for every quarter hour around %s', (from, quiet) => {
		for (let t = at(from); t < at(from) + 18 * 60 * MIN; t += 15 * MIN) {
			let first = t
			while (isQuiet(quiet, first)) first += MIN
			expect(awakeAt(quiet, t), new Date(t).toISOString()).toBe(first)
		}
	})

	it('is nothing without quiet hours', () => {
		expect(isQuiet(null, 5)).toBe(false)
		expect(awakeAt(null, 5)).toBe(5)
	})

	it('knows a time zone by its canonical name, and no other word', () => {
		expect(zoneOf('asia/jerusalem')).toBe('Asia/Jerusalem')
		expect(zoneOf('UTC')).toBe('UTC')
		expect(zoneOf('Mars/Olympus')).toBeNull()
		expect(zoneOf('')).toBeNull()
	})
})

describe('the next sync a run records', () => {
	const night = hours('23:00', '07:00')
	const facts = { intervalMs: 15 * MIN, quiet: night, newestMessageAt: null, budget: { day: '2027-01-10', rows: 1 } }
	const apply = (now: string, end: RecordedEnd, prev: SyncState = INITIAL_SYNC_STATE) => applyRun(prev, end, { ...facts, now: at(now) })

	it.each([
		['a drained run', { kind: 'stopped', stop: 'drained' }],
		['a run at its deadline', { kind: 'stopped', stop: 'deadline' }],
		['a failure to retry', { kind: 'failed', code: 'upstream', message: 'x' }],
		['a cut run', { kind: 'interrupted' }],
	] as const)('moves %s from the night to the wake time', (_what, end) => {
		expect(apply('2027-01-10T22:50:00Z', end).nextSyncAt).toBe(at('2027-01-11T07:00:00Z'))
		expect(apply('2027-01-10T12:00:00Z', end).nextSyncAt).toBe(at('2027-01-10T12:15:00Z'))
	})

	it.each([
		['spent mid-run', { kind: 'stopped', stop: 'budget' }],
		['read past the bound', { kind: 'stopped', stop: 'reads' }],
		['skipped', { kind: 'skipped', message: 'x' }],
	] as const)('moves the attempt after the reset, budget %s, to the wake time', (_what, end) => {
		expect(apply('2027-01-10T20:00:00Z', end).nextSyncAt).toBe(at('2027-01-11T07:00:00Z'))
	})

	it('records a repeated skip nothing new, at the wake time too', () => {
		const first = apply('2027-01-10T20:00:00Z', { kind: 'skipped', message: 'x' })
		expect(apply('2027-01-10T20:10:00Z', { kind: 'skipped', message: 'x' }, first)).toEqual(first)
	})

	it('keeps the alarm out of the night, whether it was due then or had passed', () => {
		const wake = at('2027-01-11T07:00:00Z')
		expect(alarmAt({ ...INITIAL_SYNC_STATE, nextSyncAt: at('2027-01-11T02:00:00Z') }, at('2027-01-10T22:00:00Z'), 15 * MIN, night)).toBe(wake)
		expect(alarmAt({ ...INITIAL_SYNC_STATE, nextSyncAt: at('2027-01-10T22:00:00Z') }, at('2027-01-10T23:30:00Z'), 15 * MIN, night)).toBe(wake)
	})
})

const clock = (ms: number): string => new Date(ms).toISOString().slice(11, 16)
const wholeMinute = (ms: number): number => Math.floor(ms / MIN) * MIN
/** Quiet hours in UTC from `from` minutes to `to` minutes around now. */
const around = (from: number, to: number) => ({ sleep: clock(Date.now() + from * MIN), wake: clock(Date.now() + to * MIN), zone: 'UTC' })
const wakeAt = (to: number): number => wholeMinute(Date.now() + to * MIN)
const choose = (h: Harness, params: unknown) => h.account.execute('sync.quiet', params, PAGES_CALLER)
const clear = { sleep: null, wake: null, zone: 'UTC' }
const inForce = (h: Harness) => h.account.sync.status().quietHours
const seeded = (state: Partial<SyncState>, row?: [number, number, string]) => ({
	seed: (sql: Sql) => {
		new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, ...state })
		if (row) {
			sql.run('CREATE TABLE IF NOT EXISTS quiet_hours (id INTEGER PRIMARY KEY, sleep_minute INTEGER, wake_minute INTEGER, zone TEXT, changed_at INTEGER)')
			sql.run('INSERT OR REPLACE INTO quiet_hours VALUES (1, ?, ?, ?, 1)', ...row)
		}
	},
})
const minuteOfDay = (ms: number): number => Math.floor(ms / MIN) % 1_440

describe('an account with quiet hours', () => {
	it('moves the next sync and its alarm to the wake time, and says it is asleep', () =>
		inAccount('quiet-move', async (h) => {
			expect(await choose(h, around(-60, 60))).toMatchObject({ ok: true })
			expect(h.state().nextSyncAt).toBe(wakeAt(60))
			expect(await h.storage.getAlarm()).toBe(wakeAt(60))
			expect(h.account.sync.status()).toMatchObject({ asleep: true, nextSyncAt: wakeAt(60), quietHours: { zone: 'UTC' } })
		}))

	it('does not connect for an alarm that fires in them, late or set before them', () => {
		const now = Date.now()
		return inAccount('quiet-alarm', async (h) => {
			const lines = captureLogs()
			await h.account.alarm()
			expect(h.wa.sockets).toHaveLength(0)
			expect(h.state().nextSyncAt).toBe(wakeAt(60))
			expect(await h.storage.getAlarm()).toBe(wakeAt(60))
			expect(lines).toEqual([expect.objectContaining({ kind: 'sync', trigger: 'alarm', run: 'skipped' })])
		}, seeded({ nextSyncAt: now }, [minuteOfDay(now - 60 * MIN), minuteOfDay(now + 60 * MIN), 'UTC']))
	})

	it('counts no lateness for the night: a sync that comes due asleep is on time at the wake', () => {
		const now = Date.now()
		return inAccount('quiet-late', async (h) => {
			const lines = captureLogs()
			const wake = wakeAt(60)
			expect(h.state().nextSyncAt).toBe(now + 10 * MIN) // due before the night
			vi.setSystemTime(now + 30 * MIN) // and delivered inside it
			await h.storage.deleteAlarm() // as Cloudflare does before it delivers one
			await h.account.alarm()
			expect(h.state().nextSyncAt).toBe(wake)
			vi.setSystemTime(wake + 1_000)
			await h.storage.deleteAlarm()
			const alarm = h.account.alarm()
			await settle(0)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(5_000)
			await alarm
			expect(lines.find((line) => line.kind === 'sync' && line.run === 'ok')).toMatchObject({ lateMs: 1_000 })
		}, seeded({ nextSyncAt: now + 10 * MIN }, [minuteOfDay(now + 20 * MIN), minuteOfDay(now + 60 * MIN), 'UTC']))
	})

	it.each(['command', 'pairing'] as const)('still runs a sync a %s asks for, and sets the next one at the wake time', (trigger) =>
		inAccount(`quiet-${trigger}`, async (h) => {
			captureLogs()
			const wake = wakeAt(60) // read once: the run moves the clock
			await choose(h, around(-60, 60))
			const run = h.account.sync.run(trigger)
			await settle(0)
			expect(h.wa.sockets).toHaveLength(1)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(trigger === 'pairing' ? 301_000 : 5_000)
			const report = await run
			expect(report).toMatchObject({ ok: true, result: { nextSyncAt: wake } }) // the answer the caller reads, not only what is stored
			expect(h.state().nextSyncAt).toBe(wake)
		}))

	it('retimes when the window shortens, and returns to the interval when it goes', () =>
		inAccount('quiet-clear', async (h) => {
			await choose(h, around(-60, 120))
			await choose(h, around(-60, 30))
			expect(h.state().nextSyncAt).toBe(wakeAt(30))
			await choose(h, clear)
			expect(inForce(h)).toBeNull()
			expect(h.state().nextSyncAt).toBe(Date.now() + 15 * MIN)
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
		}))

	it.each([
		['keeps an imminent sync when the hours change far from now', 0, 2 * MIN, around(600, 660), 2 * MIN],
		['keeps an imminent sync when the hours are cleared', 0, 2 * MIN, clear, 2 * MIN],
		['pulls a sync held for an old wake time to one interval from now', 0, 600 * MIN, around(600, 660), 15 * MIN],
		['keeps the backoff as the most a failed account waits', 3, 600 * MIN, around(600, 660), 60 * MIN],
	] as const)('%s', (what, consecutiveFailures, due, params, expected) => {
		const now = Date.now()
		return inAccount(`quiet-keep-${what.replaceAll(/[^a-z]+/g, '-')}`, async (h) => {
			vi.setSystemTime(now)
			await choose(h, around(1_200, 1_260)) // some other hours, so that clearing is a change
			await choose(h, params)
			expect(h.state().nextSyncAt).toBe(now + expected)
			expect(await h.storage.getAlarm()).toBe(now + expected)
		}, seeded({ nextSyncAt: now + due, consecutiveFailures }))
	})

	it('counts no lateness for a budget wait that hours held back and the owner then cleared', () => {
		const skippedAt = at('2030-01-10T15:00:00Z')
		return inAccount('quiet-budget-cleared', async (h) => {
			const lines = captureLogs()
			vi.setSystemTime(skippedAt)
			await choose(h, { sleep: '23:00', wake: '07:00', zone: 'UTC' })
			expect(h.state().nextSyncAt).toBe(at('2030-01-11T07:00:00Z'))
			vi.setSystemTime(at('2030-01-11T03:00:00Z'))
			await choose(h, clear)
			const due = at('2030-01-11T03:15:00Z')
			expect(h.state().nextSyncAt).toBe(due)
			vi.setSystemTime(due + 1_000)
			await h.storage.deleteAlarm()
			const alarm = h.account.alarm()
			await settle(0)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(20_000) // by 2030 the daily group query is due again, and holds the run
			await alarm
			expect(lines.find((line) => line.kind === 'sync' && line.run === 'ok')).toMatchObject({ lateMs: 1_000 })
		}, seeded({ lastAttemptAt: skippedAt, lastOutcome: 'skipped', lastError: { code: 'budget', message: 'spent' }, nextSyncAt: at('2030-01-11T07:00:00Z') }))
	})

	it('keeps a wait for the day\'s budget: at the wake time while the reset falls in the window, at the reset once it does not', () => {
		const spentAt = Date.now()
		const reset = nextAttemptAfterBudget(spentAt)
		const window = { sleep: clock(reset - 60 * MIN), wake: clock(reset + 60 * MIN), zone: 'UTC' }
		return inAccount('quiet-budget', async (h) => {
			await choose(h, window)
			expect(h.state().nextSyncAt).toBe(reset + 60 * MIN)
			await choose(h, clear)
			expect(h.state().nextSyncAt).toBe(reset)
		}, seeded({ lastAttemptAt: spentAt, lastOutcome: 'skipped', lastError: { code: 'budget', message: 'spent' }, nextSyncAt: reset }))
	})

	it('counts a budget wait with no recorded attempt from now', () => {
		const reset = nextAttemptAfterBudget(Date.now())
		return inAccount('quiet-budget-bare', async (h) => {
			await choose(h, around(-60, 60))
			await choose(h, clear)
			expect(h.state().nextSyncAt).toBe(reset)
		}, seeded({ lastError: { code: 'budget', message: 'spent' }, nextSyncAt: reset }))
	})

	it('writes three rows for a change and none for the choice in force', () =>
		inAccount('quiet-rows', async (h) => {
			const written = () => h.account.sql.counts.written
			const start = written()
			await choose(h, clear)
			expect(written() - start).toBe(0)
			const params = around(-60, 60)
			await choose(h, params)
			expect(written() - start).toBe(3) // quiet_hours, sync_state, the alarm
			await choose(h, params)
			expect(written() - start).toBe(3)
		}))

	it('stores the canonical zone, and survives a restart of the object', async () => {
		await inAccount('quiet-restart', async (h) => {
			expect(await choose(h, { sleep: '23:00', wake: '07:30', zone: 'asia/jerusalem' })).toEqual({ ok: true, value: { hours: { sleepMinute: 1_380, wakeMinute: 450, zone: 'Asia/Jerusalem' } } })
		})
		vi.useRealTimers()
		await abortAllDurableObjects()
		await inAccount('quiet-restart', async (h) => expect(h.account.sync.status().quietHours).toEqual({ sleepMinute: 1_380, wakeMinute: 450, zone: 'Asia/Jerusalem' }), { paired: false })
	})

	it('ignores a stored zone the runtime does not know, so the schedule goes on', () =>
		inAccount('quiet-damaged-zone', async (h) => expect(inForce(h)).toBeNull(), seeded({}, [60, 120, 'Mars/Olympus'])))

	it.each([
		['sleep alone', { sleep: '23:00', wake: null, zone: 'UTC' }],
		['wake alone', { sleep: null, wake: '07:00', zone: 'UTC' }],
		['the same time twice', { sleep: '07:00', wake: '07:00', zone: 'UTC' }],
		['an hour past the day', { sleep: '24:00', wake: '07:00', zone: 'UTC' }],
		['a time with one digit', { sleep: '23:00', wake: '7:00', zone: 'UTC' }],
		['seconds', { sleep: '23:00:00', wake: '07:00', zone: 'UTC' }],
		['a number', { sleep: 60, wake: '07:00', zone: 'UTC' }],
		['a zone that is none', { sleep: '23:00', wake: '07:00', zone: 'Mars/Olympus' }],
		['a very long zone', { sleep: '23:00', wake: '07:00', zone: 'x'.repeat(65) }],
		['no zone', { sleep: '23:00', wake: '07:00', zone: null }],
	])('refuses %s and stores nothing', (what, params) =>
		inAccount(`quiet-bad-${what.replaceAll(' ', '-')}`, async (h) => {
			const due = h.state().nextSyncAt
			expect(await choose(h, params)).toMatchObject({ ok: false, code: 'params' })
			expect(inForce(h)).toBeNull()
			expect(h.state().nextSyncAt).toBe(due)
		}))
})

describe('the sleeping hours form', () => {
	const account = '/ui/accounts/quiet-page'
	const card = async (cookie: string) => (await readPage(await ui(account, { cookie }))).text

	it('starts empty in UTC, shows what is saved with its zone, and clears when posted empty', async () => {
		await seedPaired('quiet-page')
		const cookie = await signIn()
		const empty = await card(cookie)
		expect(empty).toContain('<input type="hidden" name="zone" value="UTC" data-zone>')
		expect(empty).toContain('Sleep at (<span data-zone-label>UTC</span>)<input type="time" name="sleep" value="">')
		expect(empty).not.toContain('Sleeps,')

		const saved = await post(`${account}/quiet`, cookie, { sleep: '23:05', wake: '07:00', zone: 'Asia/Jerusalem' })
		expect([saved.status, saved.headers.get('Location')]).toEqual([303, account])
		const page = await card(cookie)
		expect(page).toContain('value="Asia/Jerusalem" data-zone')
		expect(page).toContain('name="sleep" value="23:05"')
		expect(page).toContain('Wake at (<span data-zone-label>Asia/Jerusalem</span>)<input type="time" name="wake" value="07:00">')
		expect(page).toMatch(/(Sleeps|Asleep now), 23:05 to 07:00 \(Asia\/Jerusalem\)\./)

		await post(`${account}/quiet`, cookie, { sleep: '', wake: '', zone: 'Asia/Jerusalem' })
		expect(await card(cookie)).toContain('name="sleep" value=""')
	})

	it('says when it is asleep', async () => {
		await seedPaired('quiet-page')
		const cookie = await signIn()
		const window = around(-60, 60)
		await post(`${account}/quiet`, cookie, window)
		const page = await card(cookie)
		expect(page).toContain(`Asleep now, ${window.sleep} to ${window.wake} (UTC).</p>`)
		await post(`${account}/quiet`, cookie, { sleep: '', wake: '', zone: 'UTC' })
	})

	it.each([{ sleep: '23:00', wake: '', zone: 'UTC' }, { sleep: '', wake: '', zone: 'nowhere' }, { zone: 'UTC' } as Record<string, string>, { sleep: '', wake: '' } as Record<string, string>])('refuses %j and keeps the hours', async (form) => {
		await seedPaired('quiet-page')
		const cookie = await signIn()
		await post(`${account}/quiet`, cookie, { sleep: '01:00', wake: '02:00', zone: 'UTC' })
		expect((await post(`${account}/quiet`, cookie, form)).status).toBe(400)
		expect(await card(cookie)).toContain('name="sleep" value="01:00"')
	})

	it('is refused to a browser that is not signed in, and from another site', async () => {
		await seedPaired('quiet-page')
		const cookie = await signIn()
		await post(`${account}/quiet`, cookie, { sleep: '', wake: '', zone: 'UTC' })
		const form = { sleep: '01:00', wake: '02:00', zone: 'UTC' }
		expect((await post(`${account}/quiet`, undefined, form)).status).toBe(401)
		expect((await ui(`${account}/quiet`, { method: 'POST', cookie, form, site: 'cross-site', origin: 'https://evil.test' })).status).toBe(403)
		expect(await card(cookie)).toContain('name="sleep" value=""')
	})
})
