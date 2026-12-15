import { runInDurableObject } from 'cloudflare:test'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { Account } from '../src/gateway'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import { message, upsert } from './fixtures/events'
import { FakeWhatsApp } from './fake-whatsapp'
import { api, failure, later, seedAccount, seedPaired, useFake } from './helpers'

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const sync = (account: string, init: { token?: string | null; body?: string } = {}) => api(`/v1/accounts/${account}/sync`, { method: 'POST', ...init })

describe('POST /sync', () => {
	it('needs the token', async () => {
		expect((await sync('api-sync', { token: null })).status).toBe(401)
	})

	it('answers 409 for an account that is not paired, without connecting', async () => {
		const res = await sync('api-sync-unpaired')
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual(failure('conflict', 'the account is not paired'))
	})

	it('refuses a body: the route takes none', async () => {
		const res = await sync('api-sync-body', { body: '{"force":true}' })
		expect(res.status).toBe(400)
	})

	it('runs in read-only mode, drains a queue, and returns the result with the real clock', async () => {
		await seedPaired('api-sync-ok')
		const wa = new FakeWhatsApp()
		await useFake('api-sync-ok', wa, (socket) =>
			later(() => {
				socket.open()
				socket.startQueue()
				socket.deliver('messages.upsert', { ...upsert(message({ id: 'API1', text: 'over http' }))['messages.upsert'], type: 'append' })
				socket.queueSent()
			}),
		)
		await runInDurableObject(env.ACCOUNT.getByName('api-sync-ok'), (instance: Account) => {
			instance.sync.timing = { ...SYNC_TIMING, quietMs: 20, quietWithoutFlagMs: 50, deadlineMs: 5_000, pollMs: 10 } // real timers here: the object's own
		})
		const res = await sync('api-sync-ok')
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ outcome: 'ok', ended: 'drained', joined: false, messagesStored: 1, newestMessageAt: expect.stringMatching(ISO), nextSyncAt: expect.stringMatching(ISO), durationMs: expect.any(Number), counters: { failures: 0, newestMessageAt: expect.stringMatching(ISO) } })
		const status = await (await api('/v1/accounts/api-sync-ok/status')).json()
		expect(status).toMatchObject({ whatsapp: 'linked', syncing: false, lastSync: { outcome: 'ok', endedAt: expect.any(String) } })
		const again = await sync('api-sync-ok')
		expect(again.status).toBe(200) // not a refusal: the store is as fresh as the run just made
		expect(again.headers.get('Retry-After')).toBeNull()
		expect(await again.json()).toEqual({ outcome: 'held', lastRunEndedAt: expect.stringMatching(/Z$/), retryAfterMs: expect.any(Number) })
		expect(wa.sockets).toHaveLength(1)
	})

	it('answers 429 with Retry-After when the day\'s budget is spent', async () => {
		await seedPaired('api-sync-budget')
		await seedAccount('api-sync-budget', (_store, sql) => new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, budgetDay: new Date().toISOString().slice(0, 10), budgetRows: 69_999 }))
		const res = await sync('api-sync-budget')
		expect(res.status).toBe(429)
		expect(await res.json()).toEqual(failure('budget'))
		const seconds = Number(res.headers.get('Retry-After'))
		expect(seconds).toBeGreaterThan(0)
		expect(seconds).toBeLessThanOrEqual(86_400)
	})
})
