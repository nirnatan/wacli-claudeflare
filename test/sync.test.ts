import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { DisconnectReason, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONNECT_WAIT_MS } from '../src/wa/session'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import { ANN, BOB, edit, keyOf, message, receiptUpdate, Status, StubType, T0, upsert } from './fixtures/events'
import { FakeWhatsApp } from './fake-whatsapp'
import { ANSWERED, captureLogs, flush, JID, seedPaired } from './helpers'
import { inAccount, io, openQueue, pastCooldown, ran, settle, startRun, stored } from './sync-helpers'
import type { Harness } from './sync-helpers'
import { Sql } from '../src/db/sql'
import type { Account } from '../src/gateway'
import { PAGES_CALLER } from '../src/scopes'

const INTERVAL = 15 * 60_000

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const append = (...messages: ReturnType<typeof message>[]) => ({ ...upsert(...messages)['messages.upsert'], type: 'append' as const }) // what an offline queue delivers

describe('a run that drains', () => {
	it('stores what the queue held, flushes before it ends the socket, and leaves no timer behind', () =>
		inAccount('sync-ok', async (h) => {
			const lines = captureLogs()
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.deliver('messages.upsert', append(message({ id: 'M1', text: 'first' }), message({ id: 'M2', at: 1, text: 'second' })))
			socket.queueSent()
			await settle(3_000)
			const report = await run
			expect(report).toEqual({ ok: true, result: { outcome: 'ok', ended: 'drained', joined: false, messagesStored: 2, newestMessageAt: (T0 + 1) * 1000, nextSyncAt: h.state().nextSyncAt, durationMs: SYNC_TIMING.quietMs, counters: expect.objectContaining({ messagesStored: 2, failures: 0, firstFailure: null, undecrypted: 0, historyStopped: null }) } })
			expect(stored(h.sql, 'M1')?.text).toBe('first')
			expect(stored(h.sql, 'M2')?.text).toBe('second')
			expect(socket.calls.slice(-4)).toEqual(['flush', 'end', 'flush', 'destroy']) // the buffer was released into ingest before the socket was ended, and again before Baileys destroyed it
			expect(vi.getTimerCount()).toBe(0)
			const state = h.state()
			expect(state).toMatchObject({ lastOutcome: 'ok', lastError: null, consecutiveFailures: 0, running: null, newestMessageAt: (T0 + 1) * 1000 })
			expect(state.nextSyncAt).toBe(state.lastAttemptAt! + INTERVAL)
			expect(await h.storage.getAlarm()).toBe(state.nextSyncAt)
			expect(lines.map((l) => l.kind)).toEqual(['connect', 'sync'])
			expect(lines[0]).toMatchObject({ kind: 'connect', ending: 'cancelled', outcome: 'ok' }) // one record of why the run stopped: the sync line
			expect(lines[1]).toMatchObject({ kind: 'sync', trigger: 'command', run: 'ok', ended: 'drained', outcome: 'ok', counters: { messagesStored: 2 }, budgetLimit: 70_000 })
			expect(lines[1]).not.toHaveProperty('lateMs')
		}))

	it('is done only after the queue was sent, Baileys stopped buffering, and nothing happened for the quiet time', () =>
		inAccount('sync-quiet', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			let done = false
			void run.then(() => (done = true))
			await settle(SYNC_TIMING.quietWithoutFlagMs - 1_000)
			expect(done).toBe(false) // no flag: the flag's quiet time does not apply
			h.wa.last.queueSent()
			await settle(SYNC_TIMING.quietMs - 100)
			expect(done).toBe(false) // the flag, then the buffer flushing, then the quiet time
			h.wa.last.deliver('messages.upsert', append(message({ id: 'LATE', text: 'late' })))
			await settle(SYNC_TIMING.quietMs - 100)
			expect(done).toBe(false) // a map restarts the quiet time
			await settle(200)
			expect(done).toBe(true)
			expect(stored(h.sql, 'LATE')?.text).toBe('late')
		}))

	it('stores a message it has already acknowledged by the next tick, while the queue is still draining', () =>
		inAccount('sync-draining', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			void socket.receive(message({ id: 'EARLY', text: 'acknowledged before the flag' }))
			await flush()
			expect(socket.calls).toContain('receipt:EARLY')
			expect(stored(h.sql, 'EARLY')).toBeNull() // WhatsApp counts it delivered, and Baileys still holds it: a deploy now would lose it
			await settle(SYNC_TIMING.pollMs)
			expect(stored(h.sql, 'EARLY')?.text).toBe('acknowledged before the flag')
			socket.queueSent()
			await settle(3_000)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
		}))

	it('stores what a buffered function still working after the flag emits within the quiet time', () =>
		inAccount('sync-buffered-work', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(10)
			const gate = Promise.withResolvers<void>()
			void h.wa.last.bufferedWork(gate.promise, 'messages.upsert', append(message({ id: 'GATED', text: 'emitted after the gate' })))
			await settle(SYNC_TIMING.quietMs - 500)
			gate.resolve()
			await settle(SYNC_TIMING.quietMs + 300)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			expect(stored(h.sql, 'GATED')?.text).toBe('emitted after the gate')
		}))

	it('cuts a buffered function that runs past the quiet time: after the flag, a tick\'s flush leaves `isBuffering()` false while it works', () =>
		inAccount('sync-buffered-long', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(10)
			const gate = Promise.withResolvers<void>()
			void h.wa.last.bufferedWork(gate.promise, 'messages.upsert', append(message({ id: 'LONG', text: 'emitted too late' })))
			await settle(SYNC_TIMING.pollMs + SYNC_TIMING.quietMs + 300)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } }) // the limit in PLAN.md, "Built in PR 7a"
			gate.resolve()
			await flush()
			expect(stored(h.sql, 'LONG')).toBeNull()
		}))

	it('writes what a buffer opened after the flag holds on the next tick, and does not let that buffer hold the run open', () =>
		inAccount('sync-buffering', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(100)
			h.wa.last.startQueue()
			h.wa.last.deliver('messages.upsert', append(message({ id: 'SLOW', text: 'held after the flag' })))
			await settle(SYNC_TIMING.pollMs)
			expect(stored(h.sql, 'SLOW')?.text).toBe('held after the flag')
			expect(h.wa.last.ev.isBuffering()).toBe(false)
			await settle(SYNC_TIMING.quietMs + 300)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
		}))

	it('drains after a tick that lands between two buffered functions, instead of leaving Baileys buffering to the deadline', () =>
		inAccount('sync-tick-between', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.queueSent() // the look at the flag sets the next tick at +250 ms
			let done = false
			void run.then(() => (done = true))
			await settle(200)
			void socket.receive(message({ id: 'A', text: 'first' })) // ends at once; Baileys checks its count 100 ms later
			await flush()
			await settle(60) // the tick at +250 lands in that gap
			const gate = Promise.withResolvers<void>()
			void socket.bufferedWork(gate.promise, 'messages.upsert', append(message({ id: 'B', at: 1, text: 'second' }))) // starts before A's check
			await flush()
			await settle(140) // A's check, at +300
			gate.resolve() // B ends before the next tick
			await flush()
			await settle(SYNC_TIMING.quietMs + 300)
			expect(done).toBe(true)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			expect(stored(h.sql, 'A')?.text).toBe('first')
			expect(stored(h.sql, 'B')?.text).toBe('second')
		}))

	it('stores a message whose receipt is sent while `end()` awaits the close, which Baileys buffers after the final flush', () =>
		inAccount('sync-emit-in-end', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.closeWs = () => socket.receive(message({ id: 'IN-END', text: 'its receipt was sent during the close' })) // buffered; Baileys flushes it 100 ms later, after `destroy`
			socket.queueSent()
			await settle(3_000)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			await flush()
			expect(socket.calls).toContain('receipt:IN-END')
			expect(stored(h.sql, 'IN-END')?.text).toBe('its receipt was sent during the close')
			expect(socket.calls.slice(-5)).toEqual(['flush', 'end', 'receipt:IN-END', 'flush', 'destroy'])
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('still destroys the buffer when the flush before it throws', () =>
		inAccount('sync-destroy-flush-throws', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.closeWs = async () => {
				socket.ev.flush = () => {
					throw new Error('a listener threw')
				}
			}
			socket.queueSent()
			await settle(3_000)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			await flush()
			expect(socket.calls.at(-1)).toBe('destroy')
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('cannot store what Baileys emits after it destroyed the buffer, and leaves no timer behind', () =>
		inAccount('sync-emit-after-destroy', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.queueSent()
			await settle(3_000)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained' } })
			await flush()
			expect(socket.calls.at(-1)).toBe('destroy')
			await socket.receive(message({ id: 'AFTER', text: 'emitted into a destroyed buffer' }))
			await settle(200) // Baileys' own 100 ms flush, to no listener
			expect(stored(h.sql, 'AFTER')).toBeNull()
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('ends at its deadline while Baileys never stops buffering, and still stores what it holds', () =>
		inAccount('sync-deadline', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			for (let at = 0; at < SYNC_TIMING.deadlineMs - 100; at += 100) {
				h.wa.last.ev.buffer() // work that buffers and emits nothing, all minute
				await settle(100)
			}
			h.wa.last.deliver('messages.upsert', append(message({ id: 'HELD', text: 'held in the buffer' }))) // after the last tick: only the final flush writes it
			await settle(100)
			const report = await run
			expect(report).toEqual({ ok: true, result: expect.objectContaining({ outcome: 'partial', ended: 'deadline', messagesStored: 1 }) })
			expect(stored(h.sql, 'HELD')?.text).toBe('held in the buffer')
			expect(h.wa.last.calls.slice(-4)).toEqual(['flush', 'end', 'flush', 'destroy'])
			expect(h.state()).toMatchObject({ lastOutcome: 'partial', lastError: null, nextSyncAt: Date.now() + INTERVAL, lastSuccessAt: null })
			expect(vi.getTimerCount()).toBe(0)
		}))
})

describe('a run the flag never reaches (production, 2026-12-14: three runs, no flag)', () => {
	it('ends `quiet` once nothing has happened for the longer quiet time, stores the queue, and counts as a success', () =>
		inAccount('sync-no-flag', async (h) => {
			const lines = captureLogs()
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.deliver('messages.upsert', append(message({ id: 'Q1', text: 'queued' })))
			await settle(1_000)
			socket.deliver('messages.upsert', append(message({ id: 'Q2', at: 1, text: 'queued later' }))) // held in the connect-time buffer until a tick writes it
			let done = false
			void run.then(() => (done = true))
			await settle(SYNC_TIMING.quietWithoutFlagMs - 100)
			expect(done).toBe(false)
			await settle(SYNC_TIMING.pollMs + 100)
			expect(done).toBe(true)
			const report = await run
			expect(report).toEqual({ ok: true, result: expect.objectContaining({ outcome: 'ok', ended: 'quiet', messagesStored: 2 }) })
			const result = ran(report)
			expect(result.durationMs).toBeLessThanOrEqual(1_000 + SYNC_TIMING.quietWithoutFlagMs + SYNC_TIMING.pollMs)
			expect(stored(h.sql, 'Q2')?.text).toBe('queued later')
			expect(h.state()).toMatchObject({ lastOutcome: 'ok', lastError: null, consecutiveFailures: 0, lastSuccessAt: result.nextSyncAt! - INTERVAL })
			const sync = lines.find((l) => l.kind === 'sync')
			expect(sync).toMatchObject({ run: 'ok', ended: 'quiet', outcome: 'ok', drain: { flagMs: null } })
			expect(lines.methods[lines.indexOf(sync!)]).toBe('log') // no warning: a run that ends this way did its job
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('ends `quiet` with every message stored when the queue arrives through Baileys\' buffered path before the first tick', () =>
		inAccount('sync-no-flag-receive', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			await Promise.all(['R1', 'R2', 'R3'].map((id, at) => socket.receive(message({ id, at, text: `queued ${id}` })))) // nested in the connect-time buffer, so Baileys schedules no flush of its own
			expect(socket.calls.filter((call) => call.startsWith('receipt:'))).toEqual(['receipt:R1', 'receipt:R2', 'receipt:R3'])
			expect(stored(h.sql, 'R1')).toBeNull()
			expect(socket.ev.isBuffering()).toBe(true)
			await settle(SYNC_TIMING.quietWithoutFlagMs + SYNC_TIMING.pollMs * 2)
			expect(await run).toMatchObject({ ok: true, result: { outcome: 'ok', ended: 'quiet', messagesStored: 3 } })
			for (const id of ['R1', 'R2', 'R3']) expect(stored(h.sql, id)?.text).toBe(`queued ${id}`)
			await flush()
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('does not end while maps keep coming less than the quiet time apart, and ends `quiet` once they stop', () =>
		inAccount('sync-no-flag-busy', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			let done = false
			void run.then(() => (done = true))
			for (let i = 0; i < 12; i++) { // 48 s, inside the deadline
				void h.wa.last.liveMessage('messages.upsert', { ...upsert(message({ id: `L${i}`, at: i, text: `live ${i}` }))['messages.upsert'], type: 'notify' })
				await settle(SYNC_TIMING.quietWithoutFlagMs - 1_000)
				expect(done).toBe(false)
			}
			await settle(SYNC_TIMING.quietWithoutFlagMs)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'quiet', outcome: 'ok', messagesStored: 12 } })
		}))

	it('keeps the flag\'s shorter quiet time when the flag does come', () =>
		inAccount('sync-flag-still', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(SYNC_TIMING.quietMs + SYNC_TIMING.pollMs)
			expect(await run).toMatchObject({ ok: true, result: { ended: 'drained', outcome: 'ok' } })
		}))
})

describe('the time of what it stores', () => {
	it('is the message\'s own, not its receipt\'s, because the sync installs the tap', () =>
		inAccount('sync-tap', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.deliver('messages.upsert', append(message({ id: 'S', fromMe: true, text: 'sent', status: Status.SERVER_ACK })))
			socket.deliver('messages.update', [receiptUpdate(keyOf('S', ANN, true), Status.DELIVERY_ACK, 30)]) // the buffer merges this into the message and with it the receipt's time
			socket.deliver('messages.upsert', append(message({ id: 'E', at: 2, text: 'original' })))
			socket.deliver('messages.update', [edit('E', 'edited', 50)])
			socket.queueSent()
			await settle(3_000)
			await run
			expect(stored(h.sql, 'S')).toMatchObject({ ts: T0 * 1000, status: Status.DELIVERY_ACK })
			expect(stored(h.sql, 'E')).toMatchObject({ ts: (T0 + 2) * 1000, text: 'edited', editedAt: (T0 + 50) * 1000 })
		}))
})

describe('what it counts', () => {
	it('counts messages that could not be decrypted, and logs a failed store at error level', () =>
		inAccount('sync-counts', async (h) => {
			const lines = captureLogs()
			const { run } = await startRun(h)
			await openQueue(h)
			const undecrypted = message({ id: 'CT', text: undefined, stub: StubType.CIPHERTEXT })
			const encode = proto.WebMessageInfo.encode.bind(proto.WebMessageInfo)
			vi.spyOn(proto.WebMessageInfo, 'encode').mockImplementation((info) => {
				if (info.key?.id === 'BAD') throw new RangeError('cannot encode')
				return encode(info)
			})
			h.wa.last.deliver('messages.upsert', append(undecrypted, message({ id: 'OK', at: 1, text: 'fine' }), message({ id: 'BAD', chat: BOB, at: 2, text: 'cannot be stored' })))
			h.wa.last.queueSent()
			await settle(3_000)
			const report = await run
			expect(report).toMatchObject({ ok: true, result: { messagesStored: 1, counters: { undecrypted: 1, failures: 1, firstFailure: 'cannot encode' } } })
			const line = lines.find((l) => l.kind === 'sync')
			expect(line).toMatchObject({ counters: { undecrypted: 1, failures: 1 }, outcome: 'error', error: { code: 'ingest', message: expect.any(String) } })
			expect(lines.methods[lines.indexOf(line!)]).toBe('error')
		}))
})

describe('a run that does not drain', () => {
	it('fails with `timeout` when the socket never opens, and backs off from the second failure on', () =>
		inAccount('sync-timeout', async (h) => {
			const lines = captureLogs()
			const first = h.account.sync.run('command')
			await settle(CONNECT_WAIT_MS)
			expect(await first).toEqual({ ok: false, failure: { code: 'timeout', message: expect.stringContaining('did not open') } })
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', lastError: { code: 'timeout' }, consecutiveFailures: 1, nextSyncAt: Date.now() + INTERVAL })
			const second = h.account.sync.run('command')
			await settle(CONNECT_WAIT_MS)
			await second
			expect(h.state()).toMatchObject({ consecutiveFailures: 2, nextSyncAt: Date.now() + 2 * INTERVAL })
			expect(await h.storage.getAlarm()).toBe(Date.now() + 2 * INTERVAL)
			expect(lines.filter((l) => l.kind === 'sync')).toHaveLength(2)
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('fails with `upstream` when WhatsApp\'s version cannot be fetched', () =>
		inAccount('sync-version', async (h) => {
			h.wa.fetchVersion = () => Promise.reject(new Error('sw.js unavailable'))
			const { run } = await startRun(h)
			const report = await run
			expect(report).toEqual({ ok: false, failure: { code: 'upstream', message: expect.stringContaining('sw.js unavailable') } })
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', lastError: { code: 'upstream' }, consecutiveFailures: 1 })
		}))

	it('stores what Baileys held when WhatsApp closes the socket first, and fails with `upstream`', () =>
		inAccount('sync-closed', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.deliver('messages.upsert', append(message({ id: 'HELD', text: 'held' })))
			h.wa.last.close(DisconnectReason.connectionClosed, 'stream errored')
			await flush()
			expect(await run).toEqual({ ok: false, failure: { code: 'upstream', message: expect.stringContaining('stream errored') } })
			expect(stored(h.sql, 'HELD')?.text).toBe('held') // the close is announced before Baileys destroys its buffer
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', consecutiveFailures: 1 })
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('records a revoked device, keeps the credentials, and leaves no alarm', () =>
		inAccount('sync-revoked', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.close(DisconnectReason.loggedOut, 'logged out')
			await flush()
			const report = await run
			expect(report).toEqual({ ok: false, failure: { code: 'upstream', message: expect.stringContaining('revoked') } })
			expect(h.account.session.state.kind).toBe('revoked')
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', lastError: { code: 'revoked' }, nextSyncAt: null, consecutiveFailures: 0 })
			expect(await h.storage.getAlarm()).toBeNull()
			expect(h.sql.all('SELECT count(*) AS n FROM auth_creds')).toEqual([{ n: 1 }])
		}))

	it('is cancelled by a logout, which also clears the alarm', () =>
		inAccount('sync-logout', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const loggedOut = h.account.execute('auth.logout', { force: false }, PAGES_CALLER)
			await flush()
			expect(await run).toEqual({ ok: false, failure: { code: 'conflict', message: 'a logout ended the run' } })
			expect(await loggedOut).toMatchObject({ ok: true })
			await io()
			expect(h.state()).toMatchObject({ lastOutcome: 'cancelled', nextSyncAt: null })
			expect(await h.storage.getAlarm()).toBeNull()
			expect(h.account.session.state.kind).toBe('unpaired')
		}))
})

describe('one socket for every caller', () => {
	it('lets a second caller join the run in flight and get its result', () =>
		inAccount('sync-join', async (h) => {
			const first = h.account.sync.run('alarm')
			await flush()
			const second = h.account.sync.run('command')
			await flush()
			await openQueue(h)
			h.wa.last.deliver('messages.upsert', append(message({ id: 'J', text: 'once' })))
			h.wa.last.queueSent()
			await settle(3_000)
			const [a, b] = await Promise.all([first, second])
			expect(h.wa.sockets).toHaveLength(1)
			expect(a).toMatchObject({ ok: true, result: { joined: false, messagesStored: 1 } })
			expect(b).toMatchObject({ ok: true, result: { joined: true, messagesStored: 1 } })
			expect(h.sql.all('SELECT count(*) AS n FROM messages')).toEqual([{ n: 1 }])
		}))

	it('gives a joiner the failure the run ended with', () =>
		inAccount('sync-join-fail', async (h) => {
			const first = h.account.sync.run('command')
			const second = h.account.sync.run('alarm')
			await settle(CONNECT_WAIT_MS)
			expect(await second).toEqual(await first)
			expect(await second).toMatchObject({ ok: false, failure: { code: 'timeout' } })
		}))

	it('starts a new run once the last one is over', () =>
		inAccount('sync-again', async (h) => {
			for (const id of ['A', 'B']) {
				const { run } = await startRun(h)
				await openQueue(h)
				h.wa.last.deliver('messages.upsert', append(message({ id, text: id })))
				h.wa.last.queueSent()
				await settle(3_000)
				expect(await run).toMatchObject({ ok: true, result: { joined: false, messagesStored: 1 } })
				await pastCooldown()
			}
			expect(h.wa.sockets).toHaveLength(2)
			expect(BOB).toBeTypeOf('string')
		}))
})

describe('what it refuses to start', () => {
	it.each([
		['unpaired', 'the account is not paired', false],
		['revoked', 'the session was revoked', true],
	])('does not connect for an account that is %s', (name, text, revoked) =>
		inAccount(
			`sync-refused-${name}`,
			async (h) => {
				const lines = captureLogs()
				const report = await h.account.sync.run('alarm')
				expect(report).toEqual({ ok: false, failure: { code: 'conflict', message: expect.stringContaining(text) } })
				expect(h.wa.sockets).toHaveLength(0)
				expect(h.state()).toMatchObject({ lastOutcome: null, nextSyncAt: null, consecutiveFailures: 0 }) // the line is the record
				expect(lines.map((l) => l.kind)).toEqual(['sync'])
			},
			{ paired: false, seed: revoked ? (sql) => sql.run("INSERT INTO session_meta (id, state, detail, updated_at) VALUES (1, 'revoked', '{\"reason\":\"r\",\"revokedAt\":1}', 1)") : undefined },
		))

	it('does not connect while a pairing is in progress', () =>
		inAccount(
			'sync-pairing',
			async (h) => {
				void h.account.session.start({ method: 'qr' }).catch(() => {})
				await flush()
				const report = await h.account.sync.run('command')
				expect(report).toEqual({ ok: false, failure: { code: 'conflict', message: expect.stringContaining('pairing') } })
			},
			{ paired: false },
		))

	it('writes no row for a refusal, however often it is asked', () =>
		inAccount(
			'sync-refused-rows',
			async (h) => {
				const rows = () => h.account.sync.status().budget.rows
				const unpaired = rows()
				expect(await h.account.execute('sync', {}, PAGES_CALLER)).toMatchObject({ ok: false, code: 'conflict' })
				expect(rows()).toBe(unpaired)
				void h.account.session.start({ method: 'qr' }).catch(() => {})
				await flush()
				const pairing = rows()
				for (let i = 0; i < 3; i++) expect(await h.account.execute('sync', {}, PAGES_CALLER)).toMatchObject({ ok: false, code: 'conflict', error: expect.stringContaining('pairing') })
				expect(rows()).toBe(pairing)
			},
			{ paired: false },
		))

	it('does not connect with less than the reserve of the day\'s budget left, and says when to ask again', () =>
		inAccount(
			'sync-budget-skip',
			async (h) => {
				const lines = captureLogs()
				const report = await h.account.sync.run('alarm')
				expect(report).toEqual({ ok: false, failure: { code: 'budget', message: expect.stringContaining('reserve'), retryAfterSeconds: expect.any(Number) } })
				expect(h.wa.sockets).toHaveLength(0)
				const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000
				expect(h.state()).toMatchObject({ lastOutcome: 'skipped', lastError: { code: 'budget' }, nextSyncAt: midnight + 5 * 60_000 })
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ run: 'skipped', error: { code: 'budget' } })
				expect(lines.methods[lines.findIndex((l) => l.kind === 'sync')]).toBe('warn') // a spent budget is the service doing its job
				expect(await h.storage.getAlarm()).toBe(midnight + 5 * 60_000)
				const rows = h.account.sync.status().budget.rows
				vi.advanceTimersByTime(60_000)
				expect(await h.account.sync.run('command')).toMatchObject({ ok: false, failure: { code: 'budget' } })
				expect(h.account.sync.status().budget.rows).toBe(rows) // the alarm already sits at 00:05, and the state already says so
			},
			{
				vars: { ROWS_BUDGET: '3000' },
				seed: (sql) => new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, budgetDay: new Date().toISOString().slice(0, 10), budgetRows: 1_500 }), // 1,500 of 3,000 left is under the reserve of 2,000
			},
		))

	it('stops mid-run when the budget is spent, and still writes every event already emitted', () =>
		inAccount(
			'sync-budget-stop',
			async (h) => {
				const { run } = await startRun(h)
				await openQueue(h)
				const many = Array.from({ length: 700 }, (_v, i) => message({ id: `B${i}`, at: i, text: `message number ${i}` }))
				h.wa.last.startQueue() // the look at the open wrote the connect's buffer; this one holds the 700
				h.wa.last.deliver('messages.upsert', append(...many))
				h.wa.last.ev.flush() // one map of 700 messages, about 4,200 rows: over the 3,000 by a whole map, which is the most a stop can overshoot
				await settle(10)
				const report = await run
				expect(report).toMatchObject({ ok: true, result: { outcome: 'partial', ended: 'budget' } })
				expect(stored(h.sql, 'B699')?.text).toBe('message number 699') // the map that spent the budget is written whole
				expect(h.wa.last.calls.slice(-4)).toEqual(['flush', 'end', 'flush', 'destroy'])
				expect(h.sql.all('SELECT count(*) AS n FROM messages')).toEqual([{ n: 700 }])
				const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000
				expect(h.state()).toMatchObject({ lastOutcome: 'partial', lastError: { code: 'budget' }, nextSyncAt: midnight + 5 * 60_000 })
				expect(vi.getTimerCount()).toBe(0)
			},
			{ vars: { ROWS_BUDGET: '3000' } },
		))
})

describe('the schedule', () => {
	it('sets one alarm for a paired account, at next_sync_at, and writes nothing when it is already right', () =>
		inAccount('sched-paired', async (h) => {
			const next = h.state().nextSyncAt!
			expect(next).toBeGreaterThan(Date.now())
			expect(await h.storage.getAlarm()).toBe(next)
			const before = h.account.sync.status().budget.rows
			await h.account.sync.ensureScheduled()
			await h.account.sync.ensureScheduled()
			expect(h.account.sync.status().budget.rows).toBe(before) // idempotent: not one row written
			expect(await h.storage.getAlarm()).toBe(next)
		}))

	it('puts back an alarm that is gone, and moves one that is wrong', () =>
		inAccount('sched-repair', async (h) => {
			const next = h.state().nextSyncAt!
			await h.storage.deleteAlarm()
			await h.account.sync.ensureScheduled()
			expect(await h.storage.getAlarm()).toBe(next)
			await h.storage.setAlarm(next + 99_000)
			await h.account.sync.ensureScheduled()
			expect(await h.storage.getAlarm()).toBe(next)
		}))

	it('sets none for an account that is not paired, and clears one that is left', () =>
		inAccount(
			'sched-unpaired',
			async (h) => {
				await h.account.sync.ensureScheduled()
				expect(await h.storage.getAlarm()).toBeNull()
				expect(h.state().nextSyncAt).toBeNull()
				await h.storage.setAlarm(Date.now() + 60_000)
				await h.account.sync.ensureScheduled()
				expect(await h.storage.getAlarm()).toBeNull()
			},
			{ paired: false },
		))

	it('follows the session: set when pairing completes, cleared by logout', () =>
		inAccount(
			'sched-follow',
			async (h) => {
				h.account.session.onLinked(() => {}) // these test the alarm, not the first sync that pairing starts
				const started = h.account.session.start({ method: 'qr' })
				await flush()
				h.wa.last.offerQr('QR-1')
				await started
				h.wa.last.accept('15550001111:7@s.whatsapp.net')
				h.wa.last.close(DisconnectReason.restartRequired)
				await flush()
				h.wa.last.open()
				await flush()
				expect(h.account.session.state.kind).toBe('paired')
				await io()
				expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
				expect(h.state().nextSyncAt).toBeGreaterThan(Date.now())
				const loggedOut = h.account.execute('auth.logout', { force: true }, PAGES_CALLER)
				await flush()
				await vi.advanceTimersByTimeAsync(0)
				expect(await loggedOut).toMatchObject({ ok: true })
				await io()
				expect(await h.storage.getAlarm()).toBeNull()
			},
			{ paired: false },
		))

	it('keeps the record of a run that starts while it waits for the alarm', () =>
		inAccount(
			'sched-race',
			async (h) => {
				h.account.session.onLinked(() => {}) // these test the alarm, not the first sync that pairing starts
				const started = h.account.session.start({ method: 'qr' })
				await flush()
				h.wa.last.offerQr('QR-1')
				await started
				h.wa.last.accept(JID)
				h.wa.last.close(DisconnectReason.restartRequired)
				await flush()
				const held = Promise.withResolvers<number | null>()
				vi.spyOn(h.storage, 'getAlarm').mockReturnValueOnce(held.promise)
				h.wa.last.open() // paired: the schedule follows, and waits for the alarm
				await flush()
				const run = h.account.sync.run('command')
				await flush()
				held.resolve(null)
				await flush()
				await io()
				expect(h.state().running).toEqual({ since: expect.any(Number), trigger: 'command' })
				h.wa.last.queueSent()
				await settle(3_000)
				expect(await run).toMatchObject({ ok: true })
			},
			{ paired: false, seed: (sql) => new GroupFetchStore(sql).record(Date.now(), ANSWERED) }, // a first run would ask for the groups
		))

	it('does not touch the alarm while a run is in flight: the run sets the next one', () =>
		inAccount('sched-active', async (h) => {
			const { run } = await startRun(h)
			await h.storage.deleteAlarm()
			await h.account.sync.ensureScheduled()
			expect(await h.storage.getAlarm()).toBeNull()
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			await run
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
		}))

	it('leaves an alarm that is due and not yet delivered: a request in that window writes nothing and the alarm fires at its time', () =>
		inAccount('sched-due', async (h) => {
			const lines = captureLogs()
			const due = h.state().nextSyncAt!
			vi.setSystemTime(due + 1_000)
			const rows = h.account.sync.status().budget.rows
			expect(await h.account.execute('auth.status', {}, PAGES_CALLER)).toMatchObject({ ok: true })
			expect(h.account.sync.status().budget.rows).toBe(rows)
			expect(h.state().nextSyncAt).toBe(due)
			expect(await h.storage.getAlarm()).toBe(due)
			const fired = h.account.alarm()
			await flush()
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			await fired
			expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ trigger: 'alarm', run: 'ok', lateMs: 1_000 })
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
			expect(h.state().nextSyncAt).toBeGreaterThan(Date.now())
		}))

	it('checks the alarm before every command, a read too, so the first request after it went missing puts it back', () =>
		inAccount('sched-every', async (h) => {
			const next = h.state().nextSyncAt
			const getAlarm = vi.spyOn(h.storage, 'getAlarm')
			await h.storage.deleteAlarm()
			await h.account.execute('chats.list', {}, PAGES_CALLER)
			expect(await h.storage.getAlarm()).toBe(next)
			getAlarm.mockClear()
			for (let i = 0; i < 3; i++) await h.account.execute('chats.list', {}, PAGES_CALLER)
			expect(getAlarm).toHaveBeenCalledTimes(3)
		}))

	it('says so in an alarm line when the alarm cannot be set, and sets it on the next request', () =>
		inAccount('sched-fail', async (h) => {
			const lines = captureLogs()
			const next = h.state().nextSyncAt
			await h.storage.deleteAlarm()
			vi.spyOn(h.storage, 'getAlarm').mockRejectedValueOnce(new Error('storage is full'))
			await expect(h.account.sync.ensureScheduled()).resolves.toBe(false)
			expect(lines).toEqual([{ kind: 'alarm', account: 'sched-fail', durationMs: expect.any(Number), outcome: 'error', error: { code: 'internal', message: 'storage is full' } }])
			expect(lines.methods).toEqual(['error'])
			expect(await h.storage.getAlarm()).toBeNull() // nothing would wake the object
			await h.account.execute('auth.status', {}, PAGES_CALLER)
			expect(await h.storage.getAlarm()).toBe(next)
		}))
})

describe('the alarm', () => {
	it('moves forward and backs off when the state can never be written, so it cannot fire in a loop', () =>
		inAccount('alarm-full', async (h) => {
			vi.spyOn(SyncStateStore.prototype, 'save').mockImplementation(() => {
				throw new Error('database or disk is full: SQLITE_FULL')
			})
			const waits: number[] = []
			for (let fire = 0; fire < 3; fire++) {
				vi.setSystemTime(Math.max(Date.now(), (await h.storage.getAlarm()) ?? 0) + 1_000)
				await h.account.execute('auth.status', {}, PAGES_CALLER) // a request between the due time and the fire leaves the alarm alone
				const firedAt = Date.now()
				await h.account.alarm()
				waits.push(((await h.storage.getAlarm()) ?? 0) - firedAt)
			}
			expect(waits).toEqual([INTERVAL, 2 * INTERVAL, 4 * INTERVAL])
		}))

	it('runs a sync whose line says how late the alarm fired, and leaves the next alarm set', () =>
		inAccount('alarm-run', async (h) => {
			const lines = captureLogs()
			const due = h.state().nextSyncAt!
			vi.setSystemTime(due + 1_500)
			const fired = h.account.alarm()
			await flush()
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			await fired
			expect(lines.map((l) => l.kind)).toEqual(['connect', 'sync'])
			expect(lines.at(-1)).toMatchObject({ kind: 'sync', trigger: 'alarm', run: 'ok', lateMs: 1_500 })
			expect(h.state().nextSyncAt).toBeGreaterThan(due)
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
		}))

	it('is one skipped sync line when it fires for an account that is no longer paired, and the alarm is cleared', () =>
		inAccount(
			'alarm-stale',
			async (h) => {
				const lines = captureLogs()
				await h.account.alarm()
				expect(lines.map((l) => [l.kind, l.outcome])).toEqual([['sync', 'error']])
				expect(lines.methods).toEqual(['warn'])
				expect(await h.storage.getAlarm()).toBeNull()
			},
			{ paired: false },
		))

	it('throws when it cannot set the next alarm, so Cloudflare retries it instead of leaving the account with none', () =>
		inAccount('alarm-unset', async (h) => {
			vi.setSystemTime(h.state().nextSyncAt! + 1_000)
			vi.spyOn(h.storage, 'setAlarm').mockRejectedValue(new Error('storage is full'))
			const fired = h.account.alarm().then(() => 'resolved', (err: unknown) => err)
			await flush()
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			expect(await fired).toEqual(new Error('the next alarm could not be set'))
		}))

	it('does not throw when the run fails, and backs off', () =>
		inAccount('alarm-fail', async (h) => {
			h.wa.fetchVersion = () => Promise.reject(new Error('down'))
			await expect(h.account.alarm()).resolves.toBeUndefined()
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', consecutiveFailures: 1 })
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
		}))

	it('joins a command\'s run in flight instead of opening a second socket', () =>
		inAccount('alarm-join', async (h) => {
			const command = h.account.execute('sync', {}, PAGES_CALLER)
			await flush()
			const fired = h.account.alarm()
			await flush()
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			await Promise.all([command, fired])
			expect(h.wa.sockets).toHaveLength(1)
		}))
})

describe('an object woken by its alarm', () => {
	/** A paired account whose `next_sync_at` passed 90 s ago, and a fresh object whose constructor reads the alarm as `alarm`: the due one it was woken for, or null. */
	async function wake(name: string, alarm: (due: number) => number | null, body: (h: Harness, due: number) => Promise<void>): Promise<void> {
		vi.useRealTimers()
		const due = Date.now() - 90_000
		await seedPaired(name)
		await runInDurableObject(env.ACCOUNT.getByName(name), async (instance: Account, state) => {
			await instance.ready // its own schedule would write over the row
			new SyncStateStore(new Sql(state.storage)).save({ ...INITIAL_SYNC_STATE, nextSyncAt: due, lastAttemptAt: due - INTERVAL, lastOutcome: 'ok' })
		})
		await abortAllDurableObjects()
		vi.spyOn(Sql.prototype, 'getAlarm').mockResolvedValueOnce(alarm(due))
		await runInDurableObject(env.ACCOUNT.getByName(name), async (account: Account, state) => {
			const wa = new FakeWhatsApp()
			account.createSocket = wa.createSocket
			await account.ready
			vi.useFakeTimers()
			const sql = new Sql(state.storage)
			await body({ account, wa, sql, storage: state.storage, state: () => new SyncStateStore(sql).load() }, due)
		})
	}

	const fireAlarm = async (h: Harness) => {
		const lines = captureLogs()
		const firedAt = Date.now()
		const fired = h.account.alarm()
		await flush()
		await openQueue(h)
		h.wa.last.queueSent()
		await settle(3_000)
		await fired
		return { firedAt, line: lines.find((l) => l.kind === 'sync') }
	}

	it('leaves the due alarm alone in the constructor, and measures lateMs from next_sync_at', () =>
		wake('wake-pending', (due) => due, async (h, due) => {
			expect(h.state().nextSyncAt).toBe(due)
			const { firedAt, line } = await fireAlarm(h)
			expect(line).toMatchObject({ trigger: 'alarm', run: 'ok', lateMs: firedAt - due })
		}))

	it('measures lateMs from the due time even when the constructor, reading no alarm, moved it forward', () =>
		wake('wake-null', () => null, async (h, due) => {
			expect(h.state().nextSyncAt).toBeGreaterThan(Date.now())
			const { firedAt, line } = await fireAlarm(h)
			expect(line).toMatchObject({ trigger: 'alarm', run: 'ok', lateMs: firedAt - due })
			expect(firedAt - due).toBeGreaterThanOrEqual(90_000)
		}))
})

describe('a run the last instance did not finish', () => {
	it('is recorded as interrupted when the object starts again, with a backoff and a log line', async () => {
		vi.useRealTimers()
		const lines = captureLogs()
		await inAccount(
			'interrupted',
			async (h) => {
				expect(h.state()).toMatchObject({ lastOutcome: 'interrupted', lastError: { code: 'interrupted' }, consecutiveFailures: 1, interruptedRuns: 1, running: null })
				expect(h.state().nextSyncAt).toBeGreaterThan(Date.now())
				expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
			},
			{ seed: (sql) => new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, running: { since: Date.now() - 5_000, trigger: 'alarm' }, consecutiveFailures: 0, lastAttemptAt: Date.now() - 5_000 }) },
		)
		expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ trigger: 'alarm', run: 'interrupted', outcome: 'error', error: { code: 'interrupted' } })
	})
})

describe('a run that breaks inside', () => {
	it('still ends: it records the failure, sets the next alarm and reports internal', () =>
		inAccount('crash-save', async (h) => {
			const lines = captureLogs()
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			const save = vi.spyOn(SyncStateStore.prototype, 'save')
			save.mockImplementationOnce(() => {
				throw new Error('disk I/O error')
			})
			await settle(3_000)
			expect(await run).toEqual({ ok: false, failure: { code: 'internal', message: 'disk I/O error' } })
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', lastError: { code: 'internal' }, running: null })
			expect(await h.storage.getAlarm()).toBe(h.state().nextSyncAt)
			expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ outcome: 'error', error: { code: 'internal', message: 'disk I/O error' } })
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('does not throw when the state cannot be written at all, and still schedules', () =>
		inAccount('crash-twice', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.queueSent()
			vi.spyOn(SyncStateStore.prototype, 'save').mockImplementationOnce(() => {
				throw new Error('first')
			}).mockImplementationOnce(() => {
				throw new Error('second')
			})
			await settle(3_000)
			expect(await run).toMatchObject({ ok: false, failure: { code: 'internal', message: 'first' } })
		}))

	it('closes the socket when a tick fails, so the object is not left billed', () =>
		inAccount('crash-timer', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			vi.spyOn(SyncStateStore.prototype, 'save').mockImplementation(() => {
				throw new Error('database or disk is full')
			})
			h.wa.last.deliver('messages.upsert', append(...Array.from({ length: 200 }, (_v, i) => message({ id: `C${i}`, at: i, text: `message ${i}` }))))
			await settle(SYNC_TIMING.pollMs) // the tick writes the map, then cannot save the day's count past 1,000 rows
			expect(await run).toEqual({ ok: false, failure: { code: 'internal', message: 'database or disk is full' } })
			expect(h.wa.last.closed).toBe(true)
			expect(vi.getTimerCount()).toBe(0)
		}))
})

describe('GET /status carries the schedule', () => {
	it('reports the last run, the next one and the day\'s rows', () =>
		inAccount('status-sync', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			h.wa.last.deliver('messages.upsert', append(message({ id: 'S1', text: 'one' })))
			h.wa.last.queueSent()
			await settle(3_000)
			await run
			const status = await h.account.execute('auth.status', {}, PAGES_CALLER)
			expect(status).toMatchObject({ ok: true, value: { sync: { lastOutcome: 'ok', consecutiveFailures: 0, running: null, intervalMinutes: 15, budget: { limit: 70_000, rows: expect.any(Number) }, databaseSize: expect.any(Number) } } })
		}))
})

describe('odd starts', () => {
	it('says in the sync line when a setting fell back to its default', () =>
		inAccount(
			'odd-fallback',
			async (h) => {
				const lines = captureLogs()
				await h.account.sync.run('alarm') // not a paired account's run, but the line is the same
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ intervalFallback: true, budgetFallback: true, budgetLimit: 70_000 })
				expect(h.account.sync.status()).toMatchObject({ intervalMinutes: 15 })
			},
			{ vars: { SYNC_INTERVAL_MINUTES: 'soon', ROWS_BUDGET: 'lots' }, paired: false },
		))

	it('fails when a paired account has no credentials to connect with', () =>
		inAccount('odd-nocreds', async (h) => {
			h.sql.run('DELETE FROM auth_creds')
			expect(await h.account.sync.run('command')).toEqual({ ok: false, failure: { code: 'upstream', message: 'could not connect' } })
			expect(h.wa.sockets).toHaveLength(0)
			expect(h.state()).toMatchObject({ lastOutcome: 'failed', consecutiveFailures: 1 })
		}))

	it('ends as it was ended when WhatsApp closes the socket in the breath after it opened', () =>
		inAccount('odd-instant-close', async (h) => {
			const { run } = await startRun(h)
			h.wa.last.open()
			h.wa.last.close(DisconnectReason.connectionClosed, 'reset')
			await flush()
			expect(await run).toEqual({ ok: false, failure: { code: 'upstream', message: expect.stringContaining('reset') } })
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('reports the run in flight in the status, and reads a damaged running record as none', () =>
		inAccount('odd-running', async (h) => {
			expect(h.state()).toMatchObject({ lastOutcome: null, running: null })
			const { run } = await startRun(h)
			expect(h.account.sync.status().running).toEqual({ since: Date.now(), trigger: 'command' })
			await openQueue(h)
			h.wa.last.queueSent()
			await settle(3_000)
			await run
		}, { seed: (sql) => sql.run('INSERT OR REPLACE INTO sync_state (id, running_since, running_trigger) VALUES (1, 5, NULL)') }))
})

describe('a run that crashes, seen from its callers', () => {
	it('is an internal error for a command, with the cause only in the log', () =>
		inAccount('crash-command', async (h) => {
			const lines = captureLogs()
			vi.spyOn(SyncStateStore.prototype, 'save').mockImplementation(() => {
				throw new Error('disk I/O error')
			})
			expect(await h.account.execute('sync', {}, PAGES_CALLER)).toEqual({ ok: false, code: 'internal', error: 'internal error' })
			vi.restoreAllMocks()
			expect(lines.find((l) => l.kind === 'command')).toMatchObject({ name: 'sync', outcome: 'error', error: { code: 'internal', message: 'disk I/O error' } })
		}))

	it('is an error sync line, and the alarm does not throw, because the next alarm is still set', () =>
		inAccount('crash-alarm', async (h) => {
			const lines = captureLogs()
			vi.spyOn(SyncStateStore.prototype, 'save').mockImplementation(() => {
				throw new Error('disk I/O error')
			})
			await expect(h.account.alarm()).resolves.toBeUndefined()
			vi.restoreAllMocks()
			expect(lines).toEqual([expect.objectContaining({ kind: 'sync', trigger: 'alarm', run: 'failed', outcome: 'error', error: { code: 'internal', message: 'disk I/O error' } })])
			expect(await h.storage.getAlarm()).toBeGreaterThan(Date.now())
		}))
})
