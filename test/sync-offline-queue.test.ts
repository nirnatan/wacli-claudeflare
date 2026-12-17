import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthStore } from '../src/wa/auth-store'
import type { ServiceCreds } from '../src/wa/app-state'
import { OfflineCatchUp, OFFLINE_BATCH } from '../src/wa/offline-queue'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { message } from './fixtures/events'
import { fail } from './fake-whatsapp'
import { captureLogs } from './helpers'
import { inAccount, openQueue, ran, settle, startRun, stored } from './sync-helpers'

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const queued = (count: number) => Array.from({ length: count }, (_, i) => message({ id: `OQ${i}`, at: i, text: `queued ${i}` }))

describe('an offline queue longer than one batch (production, 2026-12-17: previews of 367 and 447, about 100 stanzas a run, no flag)', () => {
	it('asks for each next batch until WhatsApp ends the queue, stores all of it, and ends `drained`', () =>
		inAccount('offline-long', async (h) => {
			const lines = captureLogs()
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			await socket.offlineQueue(queued(250))
			await settle(SYNC_TIMING.quietWithoutFlagMs + SYNC_TIMING.pollMs * 4)
			const result = ran(await run)
			expect(result).toMatchObject({ outcome: 'ok', ended: 'drained', messagesStored: 250 })
			expect(socket.batchRequests).toEqual([100, 100, 100]) // Baileys' first, then the service's two
			expect(socket.queueLeft).toBe(0)
			for (const id of ['OQ0', 'OQ150', 'OQ249']) expect(stored(h.sql, id)).not.toBeNull()
			const sync = lines.find((l) => l.kind === 'sync')
			expect(sync).toMatchObject({ ended: 'drained', drain: { offline: { stanzas: 250, requests: 2 }, ib: { offline_preview: { attrs: { count: 250 } }, offline: { count: 1 } } } })
			expect(sync?.drain?.flagMs).not.toBeNull()
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('makes the app-state sync it owes once the queue that carried the key share has ended', () =>
		inAccount(
			'offline-long-appstate',
			async (h) => {
				const lines = captureLogs()
				const { run } = await startRun(h)
				await openQueue(h)
				const socket = h.wa.last
				socket.shareAppStateKey() // the phone's key share, a message to this device in the queue
				await socket.offlineQueue(queued(150))
				await settle(SYNC_TIMING.quietWithoutFlagMs + SYNC_TIMING.pollMs * 4)
				expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained' })
				expect(socket.fullResyncs).toBe(1)
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ appState: { result: 'synced' } })
				expect(vi.getTimerCount()).toBe(0)
			},
			{ seed: (sql) => new AuthStore(sql).saveCreds({ ...new AuthStore(sql).loadCreds()!, appStateOwed: 3 } as ServiceCreds) },
		))

	it('asks again on a later look when a batch request fails to send', () =>
		inAccount('offline-retry', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			await socket.offlineQueue(queued(120))
			const serve = socket.sendNode
			socket.sendNode = fail('Connection Closed')
			await settle(SYNC_TIMING.pollMs * 2)
			socket.sendNode = serve
			await settle(SYNC_TIMING.quietWithoutFlagMs + SYNC_TIMING.pollMs * 4)
			expect(ran(await run)).toMatchObject({ ended: 'drained', messagesStored: 120 })
			expect(socket.batchRequests).toEqual([100, 100])
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('leaves a queue of one batch as it was: no request after Baileys\' own', () =>
		inAccount('offline-short', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			await socket.offlineQueue(queued(20))
			await settle(SYNC_TIMING.quietMs + SYNC_TIMING.pollMs * 4)
			expect(ran(await run)).toMatchObject({ ended: 'drained', messagesStored: 20 })
			expect(socket.batchRequests).toEqual([100])
			expect(vi.getTimerCount()).toBe(0)
		}))
})

describe('OfflineCatchUp', () => {
	const ib = (tag: string) => ({ tag: 'ib', attrs: {}, content: [{ tag, attrs: {} }] })
	const stanza = { tag: 'receipt', attrs: { id: 'r', offline: '0' } }
	const make = () => {
		const sent: unknown[] = []
		return { sent, catchUp: new OfflineCatchUp(async (node) => void sent.push(node)) }
	}

	it('asks only during a catch-up, after the batch has been quiet for WA Web\'s 100 ms, and stops at the end marker', () => {
		const { sent, catchUp } = make()
		catchUp.see(stanza) // before the preview: counted, never asked for
		catchUp.continue(Date.now() + 1_000)
		expect(sent).toHaveLength(0)
		catchUp.see(ib('offline_preview'))
		catchUp.see(stanza)
		catchUp.continue(Date.now() + OFFLINE_BATCH.quietMs - 1)
		expect(sent).toHaveLength(0)
		catchUp.continue(Date.now() + OFFLINE_BATCH.quietMs)
		expect(sent).toEqual([{ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] }])
		catchUp.continue(Date.now() + 1_000) // nothing arrived since
		catchUp.see(stanza)
		catchUp.see(ib('offline'))
		catchUp.continue(Date.now() + 1_000)
		expect(sent).toHaveLength(1)
		expect(catchUp.report()).toEqual({ stanzas: 3, requests: 1 })
	})

	it('ignores live stanzas, raw frames and `ib` stanzas it does not know, and never throws on a malformed frame', () => {
		const { sent, catchUp } = make()
		catchUp.see(ib('offline_preview'))
		catchUp.see({ tag: 'message', attrs: { id: 'live' } })
		catchUp.see(new Uint8Array([1]))
		catchUp.see(ib('edge_routing'))
		catchUp.see({ tag: 'ib', attrs: {} })
		expect(() => catchUp.see(null as never)).not.toThrow()
		catchUp.continue(Date.now() + 1_000)
		expect(sent).toHaveLength(0)
		expect(catchUp.report()).toEqual({ stanzas: 0, requests: 0 })
	})
})

describe('a status update sent as a `<status>` stanza', () => {
	it('goes the way of a message, which Baileys acknowledges, and a throw on that way stays out of the frame decoder', () =>
		inAccount('status-stanza', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			const node = { tag: 'status', attrs: { id: 'S1', from: 'status@broadcast', offline: '1' } }
			const routed: unknown[] = []
			socket.ws.on('CB:message', (n: unknown) => routed.push(n))
			socket.ws.emit('CB:status', node)
			expect(routed).toEqual([node])
			socket.ws.on('CB:message', () => {
				throw new Error('handler failed')
			})
			expect(() => socket.ws.emit('CB:status', node)).not.toThrow()
			socket.queueSent()
			await settle(SYNC_TIMING.quietMs + SYNC_TIMING.pollMs * 2)
			expect(ran(await run)).toMatchObject({ ended: 'drained' })
		}))
})
