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

/** A whole run to its done rule: the socket opens, the queue is sent, the run goes quiet, and the clock runs on to `ENDED_AGO_MS` after its end. */
async function fullRun(h: Harness, trigger: 'alarm' | 'command' = 'command', deliver?: () => void) {
	const { run } = await startRun(h, trigger)
	await openQueue(h)
	deliver?.()
	h.wa.last.queueSent()
	await settle(SETTLE_MS)
	return run
}

describe('a sync asked for soon after the last one', () => {
	it('answers with the run that just ended, says so, and opens no socket and writes no row', () =>
		inAccount('cooldown-reuse', async (h) => {
			const first = await fullRun(h, 'command', () => h.wa.last.deliver('messages.upsert', append(message({ id: 'C1', text: 'hello' }))))
			if (!first.ok) throw new Error('the first run failed')
			expect(first.result.reusedAgoMs).toBeUndefined()
			const rows = h.account.sync.status().budget.rows
			await settle(10_000)
			const again = await h.account.sync.run('command')
			expect(again).toEqual({ ok: true, result: { ...first.result, reusedAgoMs: ENDED_AGO_MS + 10_000 } })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.account.sync.status().budget.rows).toBe(rows)
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('holds a loop to one run a cooldown: 200 calls in a row cost one socket and one run\'s rows', () =>
		inAccount('cooldown-loop', async (h) => {
			const before = h.account.sync.status().budget.rows
			await fullRun(h)
			for (let i = 0; i < 200; i++) expect(await h.account.sync.run('command')).toMatchObject({ ok: true, result: { reusedAgoMs: expect.any(Number) } })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.account.sync.status().budget.rows - before).toBe(4) // the empty run's fixed cost (test/sync-budget.test.ts), once
		}))

	it('runs again once the cooldown has passed', () =>
		inAccount('cooldown-passed', async (h) => {
			await fullRun(h)
			await settle(SYNC_TIMING.commandCooldownMs - ENDED_AGO_MS - 1)
			expect(await h.account.sync.run('command')).toMatchObject({ ok: true, result: { reusedAgoMs: SYNC_TIMING.commandCooldownMs - 1 } })
			await settle(1)
			const next = await fullRun(h)
			expect(next).toMatchObject({ ok: true, result: { joined: false } })
			expect(next.ok && next.result.reusedAgoMs).toBeUndefined()
			expect(h.wa.sockets).toHaveLength(2)
		}))

	it('counts from a scheduled run too, and never holds back the alarm', () =>
		inAccount('cooldown-alarm', async (h) => {
			await fullRun(h, 'alarm')
			expect(await h.account.sync.run('command')).toMatchObject({ ok: true, result: { reusedAgoMs: ENDED_AGO_MS } })
			await fullRun(h, 'alarm')
			expect(h.wa.sockets).toHaveLength(2)
		}))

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
			const next = await fullRun(h)
			expect(next).toMatchObject({ ok: true })
			expect(next.ok && next.result.reusedAgoMs).toBeUndefined()
			expect(h.wa.sockets).toHaveLength(2) // the failed run never built one
		}))

	it('tells the agent so in the description it chooses the command by', () => {
		expect(commandNamed('sync').description).toContain('Called within 2 minutes of the last run that succeeded, it connects to nothing and returns that run\'s result with `reusedAgoMs`')
	})
})
