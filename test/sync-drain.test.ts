import { initAuthCreds } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { log, syncLine } from '../src/log'
import { EMPTY_COUNTERS, Intake } from '../src/wa/intake'
import type { DrainReport } from '../src/wa/intake'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { ANN, message, upsert } from './fixtures/events'
import { FakeSocket } from './fake-whatsapp'
import { captureLogs, withStore } from './helpers'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const append = (...messages: ReturnType<typeof message>[]) => ({ ...upsert(...messages)['messages.upsert'], type: 'append' as const })

/** Runs a sync to its end with `play` acting as WhatsApp, and returns the drain report of its `sync` line. */
async function drainOf(h: Harness, play: () => Promise<void>) {
	const lines = captureLogs()
	const { run } = await startRun(h)
	await openQueue(h)
	await play()
	const report = await run
	const line = lines.find((l) => l.kind === 'sync')
	return { report, drain: line?.drain as DrainReport }
}

/** Calls `step` every `everyMs` until the run's deadline has passed. */
async function repeat(everyMs: number, step: () => void): Promise<void> {
	for (let at = 0; at <= SYNC_TIMING.deadlineMs; at += everyMs) {
		step()
		await settle(everyMs)
	}
}

describe('the drain report on the sync line', () => {
	it('of a run that drains: when the flag came, how many maps carried which events, and the quiet before the end', () =>
		inAccount('drain-ok', async (h) => {
			const { report, drain } = await drainOf(h, async () => {
				h.wa.last.deliver('messages.upsert', append(message({ id: 'M1', text: 'queued' })))
				await settle(500)
				h.wa.last.queueSent()
				await settle(3_000)
			})
			expect(report).toMatchObject({ ok: true, result: { ended: 'drained' } })
			expect(report).not.toHaveProperty('result.drain') // the line's, not the result's
			expect(drain).toEqual({
				flagMs: 500,
				maps: 4, // the open's `creds.update` and `connection.update`, the tick that wrote the queue, and the flag
				lastMapMs: SYNC_TIMING.quietMs,
				lastBufferingMs: SYNC_TIMING.quietMs, // the look at the flag flushed the buffer Baileys opens there
				buffering: false,
				mapEvents: { 'creds.update': 1, 'connection.update': 2, 'messages.upsert': 1 },
			})
		}))

	it('says the flag never arrived: `flagMs` is null, and the run ended `quiet`', () =>
		inAccount('drain-no-flag', async (h) => {
			const { report, drain } = await drainOf(h, async () => {
				await settle(SYNC_TIMING.deadlineMs)
			})
			expect(report).toMatchObject({ ok: true, result: { ended: 'quiet' } })
			expect(drain).toMatchObject({ flagMs: null, buffering: false, lastBufferingMs: SYNC_TIMING.quietWithoutFlagMs }) // the look at the open wrote the connect's buffer, and nothing buffered again
		}))

	it('says (b), Baileys buffered on every tick and no map came: `lastMapMs` is long and `lastBufferingMs` short', () =>
		inAccount('drain-buffering', async (h) => {
			const { report, drain } = await drainOf(h, async () => {
				h.wa.last.queueSent()
				await settle(10)
				await repeat(200, () => h.wa.last.ev.buffer()) // work that buffers and emits nothing
			})
			expect(report).toMatchObject({ ok: true, result: { ended: 'deadline' } })
			expect(drain).toMatchObject({ flagMs: 0, maps: 3, lastBufferingMs: expect.any(Number) })
			expect(drain.lastMapMs).toBeGreaterThan(SYNC_TIMING.deadlineMs - 1_000)
			expect(drain.lastBufferingMs).toBeLessThan(SYNC_TIMING.quietMs)
		}))

	it('says (c), maps kept coming: `lastMapMs` under the quiet time, and `mapEvents` names what they carried', () =>
		inAccount('drain-maps', async (h) => {
			const { report, drain } = await drainOf(h, async () => {
				h.wa.last.queueSent()
				await settle(10)
				await repeat(1_000, () => h.wa.last.deliver('presence.update', { id: ANN, presences: {} })) // not bufferable: one map each, with nothing to store
			})
			expect(report).toMatchObject({ ok: true, result: { ended: 'deadline', messagesStored: 0 } })
			expect(drain).toMatchObject({ flagMs: 0, buffering: false, lastBufferingMs: expect.any(Number) })
			expect(drain.lastMapMs).toBeLessThan(SYNC_TIMING.quietMs)
			expect(drain.mapEvents['presence.update']).toBeGreaterThanOrEqual(59)
		}))
})

describe('the drain report itself', () => {
	it('counts an event name Baileys does not declare as `other`, and has no `flagMs` without an open', () =>
		withStore((_store, sql) => {
			const socket = new FakeSocket(initAuthCreds())
			const intake = new Intake(socket, socket.creds, sql, () => {})
			socket.ev.emit('not.an.event' as 'call', [])
			intake.flag()
			expect(intake.drain(Date.now())).toMatchObject({ flagMs: null, maps: 1, mapEvents: { other: 1 } })
		}))

	it('keeps every event name readable in the logged line: names are keys, and `log` redacts values only', () => {
		const lines = captureLogs()
		const mapEvents = { 'messaging-history.set': 1, 'newsletter-participants.update': 2, 'message-receipt.update': 3, other: 4 }
		log(syncLine('acct', { trigger: 'alarm', run: 'partial', durationMs: 60_000, ended: 'deadline', counters: EMPTY_COUNTERS, drain: { flagMs: null, maps: 10, lastMapMs: null, lastBufferingMs: 0, buffering: true, mapEvents }, consecutiveFailures: 0, budgetRows: 1, budgetLimit: 70_000 }))
		expect(lines[0]).toMatchObject({ kind: 'sync', drain: { flagMs: null, maps: 10, lastMapMs: null, lastBufferingMs: 0, buffering: true, mapEvents } })
	})
})
