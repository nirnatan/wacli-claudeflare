import { initAuthCreds, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { log, syncLine } from '../src/log'
import { EMPTY_COUNTERS, Intake } from '../src/wa/intake'
import type { DrainReport } from '../src/wa/intake'
import { LOGGER_LINES_PER_SOCKET } from '../src/wa/socket-options'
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
	return { report, drain: line?.drain as DrainReport, lines }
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
				upserts: { append: 1 },
				ib: { offline: { count: 1, firstMs: 500, notFirst: 0, attrs: { count: 0 } } },
				offline: { stanzas: 0, requests: 0 }, // the queue was delivered as events, not frames
				logger: { written: 0, dropped: 0 },
				history: { recentMs: null, counterMs: null, chunks: 0, sets: 0, pendingMs: null },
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

describe('what the drain report says about the missing flag', () => {
	it('counts the `ib` stanzas by child, with the numbers of the queue\'s preview and end, and says when `offline` did not lead its stanza', () =>
		inAccount('drain-ib', async (h) => {
			const { report, drain } = await drainOf(h, async () => {
				const socket = h.wa.last
				await settle(100)
				socket.ib({ tag: 'offline_preview', attrs: { count: '12', message: '3', receipt: '8', notification: '1', from: '15550001111@s.whatsapp.net', t: 'soon', Version: '2', '': '' } })
				await settle(100)
				socket.ib({ tag: 'offline_preview', attrs: { count: '99' } }) // a second preview: only the first one's numbers are kept
				socket.ib({ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '1797000000' } }, { tag: 'offline', attrs: { count: '12' } }) // Baileys' `CB:ib,,offline` handler never sees this one
				socket.ib({ tag: 'edge_routing', attrs: {} })
				socket.ib({ tag: 'something_new', attrs: {} })
				socket.ib()
				socket.ws.emit('CB:ib', null) // nothing it can read: counted nowhere, and it does not throw into Baileys' frame decoder
				await settle(SYNC_TIMING.deadlineMs)
			})
			expect(report).toMatchObject({ ok: true, result: { ended: 'quiet' } })
			expect(drain.flagMs).toBeNull()
			expect(drain.ib).toEqual({
				offline_preview: { count: 2, firstMs: 100, notFirst: 0, attrs: { count: 12, message: 3, receipt: 8, notification: 1 } }, // the JID, the word and the odd names are dropped
				dirty: { count: 1, firstMs: 200, notFirst: 0 },
				offline: { count: 1, firstMs: 200, notFirst: 1, attrs: { count: 12 } },
				edge_routing: { count: 1, firstMs: 200, notFirst: 0 },
				other: { count: 2, firstMs: 200, notFirst: 0 }, // an unknown child, and a stanza with none
			})
		}))

	it('counts `messages.upsert` maps by type: `append` for what WhatsApp marked offline, `notify` for what came live', () =>
		inAccount('drain-upserts', async (h) => {
			const { drain } = await drainOf(h, async () => {
				const socket = h.wa.last
				socket.deliver('messages.upsert', append(message({ id: 'Q1', text: 'queued' })))
				await settle(SYNC_TIMING.pollMs)
				void socket.liveMessage('messages.upsert', { ...upsert(message({ id: 'L1', at: 1, text: 'live' }))['messages.upsert'], type: 'notify' })
				await settle(SYNC_TIMING.pollMs)
				socket.deliver('messages.upsert', { ...upsert(message({ id: 'X1', at: 2, text: 'odd' }))['messages.upsert'], type: 'replay' as 'notify' })
				await settle(SYNC_TIMING.deadlineMs)
			})
			expect(drain.upserts).toEqual({ append: 1, notify: 1, other: 1 })
		}))

	it('carries how many lines Baileys\' logger wrote for the socket and how many its cap held back', () =>
		inAccount('drain-logger', async (h) => {
			const { drain, lines } = await drainOf(h, async () => {
				for (let i = 0; i < LOGGER_LINES_PER_SOCKET + 3; i++) h.wa.last.logger.warn({ err: new Error('no answer') }, 'failed to send initial passive iq')
				await settle(SYNC_TIMING.deadlineMs)
			})
			expect(drain.logger).toEqual({ written: LOGGER_LINES_PER_SOCKET, dropped: 3 })
			expect(lines.filter((l) => l.kind === 'dependency')).toHaveLength(LOGGER_LINES_PER_SOCKET)
			expect(lines.find((l) => l.kind === 'dependency')).toEqual({ kind: 'dependency', method: 'warn', outcome: 'error', error: { code: 'logger', message: 'failed to send initial passive iq' } })
		}))
})

describe('the drain report itself', () => {
	it('counts an event name Baileys does not declare as `other`, and times from its creation without an open', () =>
		withStore((_store, sql) => {
			const socket = new FakeSocket(initAuthCreds())
			const intake = new Intake(socket, { creds: socket.creds, logged: socket.logged, saveCreds: () => {} }, sql, () => {}, () => ({ messages: 0, rows: 0 }))
			socket.ev.emit('not.an.event' as 'call', [])
			vi.advanceTimersByTime(30)
			socket.ib({ tag: 'offline', attrs: { count: '0' } })
			intake.flag()
			expect(intake.drain(Date.now())).toMatchObject({ flagMs: null, maps: 1, mapEvents: { other: 1 }, upserts: {}, ib: { offline: { firstMs: 30 } } })
		}))

	it('times the history signals from creation when the socket never opened, and counts only the notifications Baileys processes', () =>
		withStore((_store, sql) => {
			const socket = new FakeSocket(initAuthCreds())
			const intake = new Intake(socket, { creds: socket.creds, logged: socket.logged, saveCreds: () => {} }, sql, () => {}, () => ({ messages: 0, rows: 0 }))
			const { HistorySyncType } = proto.Message
			const notification = (syncType: proto.Message.HistorySyncType, fromMe = true) => ({ key: { id: `N${syncType}`, fromMe }, message: { protocolMessage: { historySyncNotification: { syncType } } } })
			const recentStatus = (status: 'complete' | 'paused') => socket.ev.emit('messaging-history.status', { syncType: proto.HistorySync.HistorySyncType.RECENT, status, explicit: status === 'complete' })
			vi.advanceTimersByTime(40)
			socket.ev.emit('messaging-history.status', { syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP, status: 'complete', explicit: true })
			socket.ev.emit('creds.update', { accountSyncCounter: 0 })
			expect(intake.historyComplete).toBe(false) // neither is RECENT's end or a counter above 0
			socket.ev.emit('messages.upsert', { messages: [notification(HistorySyncType.RECENT, false), notification(HistorySyncType.FULL), { key: { id: 'none', fromMe: true }, message: null }], type: 'notify' })
			recentStatus('complete')
			recentStatus('paused')
			expect({ pending: intake.historyPendingAt, recent: intake.recentEndAt }).toEqual({ pending: null, recent: null }) // someone else's RECENT and a refused type: Baileys emits no set for either
			socket.ev.emit('messages.upsert', { messages: [notification(HistorySyncType.PUSH_NAME)], type: 'notify' })
			recentStatus('complete')
			expect(intake.recentEndAt).toBeNull() // a `complete` that does not follow our own RECENT notification
			socket.ev.emit('messages.upsert', { messages: [notification(HistorySyncType.RECENT)], type: 'notify' })
			socket.ev.emit('messages.upsert', { messages: [{ key: { id: 'live' }, message: { conversation: 'hi' } }], type: 'notify' })
			recentStatus('paused') // Baileys' timer, after other traffic
			vi.advanceTimersByTime(10)
			socket.ev.emit('creds.update', { accountSyncCounter: 1 })
			expect(intake.historyComplete).toBe(true)
			expect(intake.drain(Date.now()).history).toEqual({ recentMs: 40, counterMs: 50, chunks: 2, sets: 0, pendingMs: 40 }) // the RECENT chunk is still downloading
			socket.ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], syncType: proto.HistorySync.HistorySyncType.RECENT })
			expect(intake.drain(Date.now()).history).toEqual({ recentMs: 40, counterMs: 50, chunks: 2, sets: 1, pendingMs: null })
		}))

	it('keeps every event name readable in the logged line: names are keys, and `log` redacts values only', () => {
		const lines = captureLogs()
		const mapEvents = { 'messaging-history.set': 1, 'newsletter-participants.update': 2, 'message-receipt.update': 3, other: 4 }
		const ib = { offline_preview: { count: 1, firstMs: -40, notFirst: 0, attrs: { count: 12, notification: 1 } }, downgrade_webclient: { count: 1, firstMs: 3, notFirst: 0 } }
		log(syncLine('acct', { trigger: 'alarm', run: 'partial', durationMs: 60_000, ended: 'deadline', counters: EMPTY_COUNTERS, drain: { flagMs: null, maps: 10, lastMapMs: null, lastBufferingMs: 0, buffering: true, mapEvents, upserts: { append: 2 }, ib, offline: { stanzas: 100, requests: 0 }, logger: { written: 1, dropped: 0 }, history: { recentMs: null, counterMs: null, chunks: 0, sets: 0, pendingMs: null } }, consecutiveFailures: 0, budgetRows: 1, budgetLimit: 70_000 }))
		expect(lines[0]).toMatchObject({ kind: 'sync', drain: { flagMs: null, maps: 10, lastMapMs: null, lastBufferingMs: 0, buffering: true, mapEvents, upserts: { append: 2 }, ib, offline: { stanzas: 100, requests: 0 }, logger: { written: 1, dropped: 0 } } })
	})
})
