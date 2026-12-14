import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SCHEDULE_TRUST_MS } from '../src/wa/sync'
import { flush } from './helpers'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe('what a request waits for before its command (PLAN.md, PR 8 Perf)', () => {
	it('is not the alarm API: a read right after startup, and every read for the next minute, asks it nothing', () =>
		inAccount('trust-reads', async (h) => {
			const getAlarm = vi.spyOn(h.storage, 'getAlarm')
			for (let i = 0; i < 20; i++) expect(await h.account.execute('chats.list', {})).toMatchObject({ ok: true })
			expect(getAlarm).not.toHaveBeenCalled()
		}))

	it('is one question after the minute, and the next minute trusts its answer', () =>
		inAccount('trust-expiry', async (h) => {
			const getAlarm = vi.spyOn(h.storage, 'getAlarm')
			await vi.advanceTimersByTimeAsync(SCHEDULE_TRUST_MS / 2)
			await h.account.execute('chats.list', {})
			expect(getAlarm).not.toHaveBeenCalled()
			await vi.advanceTimersByTimeAsync(SCHEDULE_TRUST_MS / 2 + 1_000) // the startup's own check was a little before the fake clock began
			await h.account.execute('chats.list', {})
			await h.account.execute('chats.list', {})
			expect(getAlarm).toHaveBeenCalledTimes(1)
			await vi.advanceTimersByTimeAsync(SCHEDULE_TRUST_MS)
			await h.account.execute('chats.list', {})
			expect(getAlarm).toHaveBeenCalledTimes(2)
		}))

	it('still puts back a missing alarm, by the first request after the minute', () =>
		inAccount('trust-repair', async (h) => {
			const next = h.state().nextSyncAt
			await h.storage.deleteAlarm()
			await h.account.execute('chats.list', {})
			expect(await h.storage.getAlarm()).toBeNull() // within the minute a check that found it right is trusted
			await vi.advanceTimersByTimeAsync(SCHEDULE_TRUST_MS)
			await h.account.execute('chats.list', {})
			expect(await h.storage.getAlarm()).toBe(next)
		}))

	it('never trusts a check that failed, so the next request repeats it', () =>
		inAccount('trust-failed', async (h) => {
			const getAlarm = vi.spyOn(h.storage, 'getAlarm')
			getAlarm.mockRejectedValueOnce(new Error('storage is full'))
			await vi.advanceTimersByTimeAsync(SCHEDULE_TRUST_MS)
			await h.account.execute('chats.list', {}) // its check fails, and the command still runs
			expect(getAlarm).toHaveBeenCalledTimes(1)
			expect(h.account.sync.scheduleTrusted()).toBe(false)
			await h.account.execute('chats.list', {})
			expect(getAlarm).toHaveBeenCalledTimes(2)
			expect(h.account.sync.scheduleTrusted()).toBe(true)
		}))

	it('does not trust a check that has not answered, and trusts a run in flight, which sets the next alarm itself', () =>
		inAccount('trust-flight', async (h) => {
			const held = Promise.withResolvers<number | null>()
			vi.spyOn(h.storage, 'getAlarm').mockReturnValueOnce(held.promise)
			const check = h.account.sync.ensureScheduled()
			await flush()
			expect(h.account.sync.scheduleTrusted()).toBe(false)
			held.resolve(h.state().nextSyncAt)
			await check
			expect(h.account.sync.scheduleTrusted()).toBe(true)
			await vi.advanceTimersByTimeAsync(SCHEDULE_TRUST_MS)
			expect(h.account.sync.scheduleTrusted()).toBe(false)
			const { run } = await startRun(h)
			expect(h.account.sync.scheduleTrusted()).toBe(true)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			await run
		}))
})
