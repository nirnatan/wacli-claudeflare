import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { message, upsert } from './fixtures/events'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { commandNamed } from '../src/commands/registry'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

const append = (...messages: ReturnType<typeof message>[]) => ({ ...upsert(...messages)['messages.upsert'], type: 'append' as const })

const SETTLE_MS = 3_000
const ENDED_AGO_MS = SETTLE_MS - SYNC_TIMING.quietMs // the run ends quietMs after the flag, then the settle runs on
const COOLDOWN = SYNC_TIMING.commandCooldownMs

/** A whole run to its done rule: the socket opens, the queue is sent, the run goes quiet, and the clock runs on to `ENDED_AGO_MS` after its end. */
async function fullRun(h: Harness, trigger: 'alarm' | 'command' = 'command', deliver?: () => void) {
	const { run } = await startRun(h, trigger)
	await openQueue(h)
	deliver?.()
	h.wa.last.queueSent()
	await settle(SETTLE_MS)
	return run
}

/** A run that never goes quiet: Baileys buffers all minute, so it ends at its deadline. */
async function deadlineRun(h: Harness) {
	const { run } = await startRun(h)
	await openQueue(h)
	for (let at = 0; at < SYNC_TIMING.deadlineMs; at += 100) {
		h.wa.last.ev.buffer()
		await settle(100)
	}
	return run
}

describe('a sync asked for soon after a sync the caller asked for', () => {
	it('is held: no socket, no row, and a result that is no run\'s, with when that run ended and when to ask again', () =>
		inAccount('cooldown-held', async (h) => {
			const first = await fullRun(h, 'command', () => h.wa.last.deliver('messages.upsert', append(message({ id: 'C1', text: 'hello' }))))
			expect(first).toMatchObject({ ok: true, result: { outcome: 'ok', messagesStored: 1 } })
			const endedAt = Date.now() - ENDED_AGO_MS
			const rows = h.account.sync.status().budget.rows
			await settle(10_000)
			expect(await h.account.sync.run('command')).toEqual({ ok: true, result: { outcome: 'held', lastRunEndedAt: new Date(endedAt).toISOString(), retryAfterMs: COOLDOWN - ENDED_AGO_MS - 10_000 } })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.account.sync.status().budget.rows).toBe(rows)
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('runs again once `retryAfterMs` has passed, and not a millisecond before', () =>
		inAccount('cooldown-passed', async (h) => {
			await fullRun(h)
			const held = await h.account.sync.run('command')
			if (!held.ok || held.result.outcome !== 'held') throw new Error('the call was not held')
			await settle(held.result.retryAfterMs - 1)
			expect(await h.account.sync.run('command')).toMatchObject({ ok: true, result: { outcome: 'held', retryAfterMs: 1 } })
			await settle(1)
			expect(await fullRun(h)).toMatchObject({ ok: true, result: { outcome: 'ok', joined: false } })
			expect(h.wa.sockets).toHaveLength(2)
		}))

	it('never counts from a scheduled run: a command right after the alarm\'s run connects, and the alarm is never held', () =>
		inAccount('cooldown-alarm', async (h) => {
			await fullRun(h, 'alarm', () => h.wa.last.deliver('messages.upsert', append(message({ id: 'A1', text: 'scheduled' }))))
			expect(await fullRun(h)).toMatchObject({ ok: true, result: { outcome: 'ok', joined: false } })
			expect(await fullRun(h, 'alarm')).toMatchObject({ ok: true, result: { outcome: 'ok' } })
			expect(h.wa.sockets).toHaveLength(3)
		}))

	it('forgets a run that ended at its deadline: the next command connects', () =>
		inAccount('cooldown-deadline', async (h) => {
			expect(await deadlineRun(h)).toMatchObject({ ok: true, result: { outcome: 'partial', ended: 'deadline' } })
			await settle(5_000)
			expect(await fullRun(h)).toMatchObject({ ok: true, result: { outcome: 'ok' } })
			expect(h.wa.sockets).toHaveLength(2)
		}))

	it('forgets a run the budget stopped: the next command gets the budget\'s refusal, not that run', () =>
		inAccount(
			'cooldown-budget',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.startQueue()
				h.wa.last.deliver('messages.upsert', append(...Array.from({ length: 700 }, (_v, i) => message({ id: `B${i}`, at: i, text: `message number ${i}` }))))
				h.wa.last.ev.flush()
				await settle(10)
				expect(await run).toMatchObject({ ok: true, result: { outcome: 'partial', ended: 'budget' } })
				expect(await h.account.sync.run('command')).toMatchObject({ ok: false, failure: { code: 'budget', retryAfterSeconds: expect.any(Number) } })
			},
			{ vars: { ROWS_BUDGET: '3000' } },
		))

	it('forgets a success once a later run fails, so the next call tries again', () =>
		inAccount('cooldown-failed', async (h) => {
			await fullRun(h)
			h.wa.fetchVersion = async () => {
				throw new Error('down')
			}
			const { run } = await startRun(h, 'alarm')
			await settle(100)
			expect(await run).toMatchObject({ ok: false })
			h.wa.fetchVersion = async () => {}
			expect(await fullRun(h)).toMatchObject({ ok: true, result: { outcome: 'ok' } })
			expect(h.wa.sockets).toHaveLength(2) // the failed run never built one
		}))

	it('forgets it when the account stops being paired', () =>
		inAccount('cooldown-unpaired', async (h) => {
			await fullRun(h)
			const paired = h.account.session.state
			const state = vi.spyOn(h.account.session, 'state', 'get').mockReturnValue({ kind: 'unpaired' })
			await h.account.sync.ensureScheduled() // what the session's watcher calls on every change of state
			state.mockReturnValue(paired)
			expect(await fullRun(h)).toMatchObject({ ok: true, result: { outcome: 'ok' } })
			expect(h.wa.sockets).toHaveLength(2)
		}))

	it('holds a loop: 200 calls in a row cost one socket and one run\'s rows, and a loop that waits as told costs one run a cooldown', () =>
		inAccount('cooldown-loop', async (h) => {
			const before = h.account.sync.status().budget.rows
			await fullRun(h)
			for (let i = 0; i < 200; i++) expect(await h.account.sync.run('command')).toMatchObject({ ok: true, result: { outcome: 'held' } })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.account.sync.status().budget.rows - before).toBe(4) // the empty run's fixed cost (test/sync-budget.test.ts), once
			for (let round = 0; round < 4; round++) {
				const held = await h.account.sync.run('command')
				if (!held.ok || held.result.outcome !== 'held') throw new Error('the call was not held')
				await settle(held.result.retryAfterMs)
				await fullRun(h)
			}
			expect(h.wa.sockets).toHaveLength(5)
			expect(h.account.sync.status().budget.rows - before).toBe(5 * 4)
		}))

	it('tells the agent what a held call means and when it may sync again', () => {
		expect(commandNamed('sync').description).toContain('`outcome: "held"`')
		expect(commandNamed('sync').description).toContain('`retryAfterMs`')
		expect(commandNamed('sync').description).toContain('2 minutes')
	})
})
