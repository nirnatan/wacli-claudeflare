import { DisconnectReason, processSyncAction, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../src/db/sql'
import { findChat } from '../src/store/chats'
import { findContact } from '../src/store/contacts'
import { listMessages } from '../src/store/messages'
import { AuthStore, storedAppStateComplete } from '../src/wa/auth-store'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { APP_STATE } from '../src/wa/app-state'
import type { ServiceCreds } from '../src/wa/app-state'
import { SETTLE_MS } from '../src/wa/connection'
import { CONNECT_WAIT_MS } from '../src/wa/session'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import { PAGES_CALLER } from '../src/scopes'
import { ANN, archive, BOB, chat, GROUP, markedRead, markedUnread, message, ME, mute, MUTE_UNTIL, pin, PIN_AT, run as store, T0, unarchive, upsert } from './fixtures/events'
import { ANSWERED, captureLogs, flush, JID } from './helpers'
import { fail, hang } from './fake-whatsapp'
import type { FakeSocket } from './fake-whatsapp'
import { inAccount, ran, settle } from './sync-helpers'
import type { Harness } from './sync-helpers'

const { INITIAL_BOOTSTRAP, INITIAL_STATUS_V3, FULL, RECENT, PUSH_NAME } = proto.HistorySync.HistorySyncType

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const append = (...messages: ReturnType<typeof message>[]) => ({ ...upsert(...messages)['messages.upsert'], type: 'append' as const }) // what an offline queue delivers
const olderThanLive = (n: number) => Array.from({ length: n }, (_, i) => message({ id: `H${i}`, at: i, text: `history ${i}` })) // all older than the live message at +1000

/** The user scans the code and the phone accepts: WhatsApp closes the socket and the service opens the reconnection that pairing needs, which becomes the first sync. */
async function pair(h: Harness): Promise<void> {
	const started = h.account.session.start({ method: 'qr' })
	await flush()
	h.wa.last.offerQr('QR-1')
	await started
	h.wa.last.accept(JID)
	h.wa.last.close(DisconnectReason.restartRequired)
	await flush()
	h.wa.last.open()
	await flush()
	h.wa.last.startQueue() // a paired device buffers from the connect
}

const noGroupQuery = { paired: false, seed: (sql: Sql) => new GroupFetchStore(sql).record(Date.now(), ANSWERED) }

/** The first sync is cut before any history: WhatsApp closes the pairing's connection, as a deploy or a close would leave it. */
async function cutFirstSync(h: Harness): Promise<void> {
	await pair(h)
	h.wa.last.close(DisconnectReason.connectionClosed)
	await settle(100)
	expect(h.state()).toMatchObject({ running: null, lastOutcome: 'failed' })
}

/** An alarm run whose socket opens and whose queue WhatsApp has sent, after `queue` played what the queue held. The run is in `run`: awaiting it waits for the whole sync. */
async function alarmRun(h: Harness, queue: (socket: FakeSocket) => Promise<void> | void = () => {}) {
	const run = h.account.sync.run('alarm')
	await flush()
	const socket = h.wa.last
	socket.open()
	socket.startQueue()
	await queue(socket)
	socket.queueSent()
	await settle(100)
	return { run, socket }
}

const savedCreds = (h: Harness): ServiceCreds | null => new AuthStore(h.sql).loadCreds()

describe('the first sync after pairing', () => {
	it('takes over the pairing connection and ends only after RECENT and the app-state sync, with the history stored whole and in order', () =>
		inAccount(
			'hist-first',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				expect(h.account.session.state.kind).toBe('paired')
				expect(h.account.sync.status().running).toEqual({ since: expect.any(Number), trigger: 'pairing' })
				expect(h.sql.all<{ running_trigger: string }>('SELECT running_trigger FROM sync_state')).toEqual([{ running_trigger: 'command' }]) // a value the previous version reads, in the minute two versions answer or after a rollback
				const joined = h.account.sync.run('command') // joins the first sync, so the test can wait for it
				socket.deliver('messages.upsert', append(message({ id: 'L1', at: 1000, text: 'live while history comes' })))
				socket.queueSent()
				await settle(1_000)
				const appState = Promise.withResolvers<void>()
				socket.appStateGate = appState.promise // the app-state sync the first chunk starts is slow
				void socket.history(INITIAL_BOOTSTRAP, { contacts: [{ id: ANN, name: 'Ann Saved' }] })
				await settle(SETTLE_MS + 1_000)
				expect(socket.closed).toBe(false) // INITIAL_BOOTSTRAP's end is not the end, and nothing settles the pairing connection after 30 s: the first sync owns it

				void socket.history(RECENT, { chats: [chat({ id: ANN, name: 'Ann', unreadCount: 2, conversationTimestamp: T0 + 1000 })], messages: olderThanLive(3) })
				await settle(10_000)
				expect(socket.closed).toBe(false) // RECENT waits behind the first chunk's app-state sync: Baileys handles one message at a time
				expect(h.state().running).not.toBeNull()

				appState.resolve()
				await settle(SYNC_TIMING.quietMs + 500)
				const report = ran(await joined)
				expect(report).toMatchObject({ outcome: 'ok', ended: 'drained', joined: true })
				expect(socket.closed).toBe(true)
				expect(report.counters).toMatchObject({ historyStored: 3, historySkipped: 0, historyStopped: null, failures: 0, messagesStored: 4 })

				const found = findChat(h.sql, [ANN])!
				expect(found.row).toMatchObject({ name: 'Ann', unreadCount: 2, lastMessageAt: (T0 + 1000) * 1000 }) // the newer live message stayed the newest
				expect(findContact(h.sql, [ANN])?.row.savedName).toBe('Ann Saved')
				const sources = listMessages(h.sql, { chatId: found.row.id, after: null, since: null, limit: 10 }).items.map((m) => [m.waId, m.source])
				expect(sources).toEqual([['L1', 'live'], ['H2', 'history'], ['H1', 'history'], ['H0', 'history']])
				expect(h.account.session.state.kind).toBe('paired')
				expect(h.state()).toMatchObject({ lastOutcome: 'ok', running: null })
				expect(vi.getTimerCount()).toBe(0)

				const sync = lines.find((l) => l.kind === 'sync')
				expect(sync).toMatchObject({ trigger: 'pairing', run: 'ok', ended: 'drained', counters: { historyStored: 3 }, drain: { history: { recentMs: expect.any(Number), counterMs: expect.any(Number), chunks: 2, sets: 2, pendingMs: null } } })
			},
			noGroupQuery,
		))

	it('waits for the set of the chunk that completed RECENT, which Baileys emits only after it has downloaded and decoded that chunk', () =>
		inAccount(
			'hist-download',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				const download = Promise.withResolvers<void>()
				void socket.history(RECENT, { messages: olderThanLive(3), download: download.promise })
				await settle(10_000) // RECENT's `complete` and the counter have come; the chunk they end has not
				expect(socket.closed).toBe(false)
				download.resolve()
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { historyStored: 3 } })
			},
			noGroupQuery,
		))

	it('stops waiting for the chunk that completed RECENT when its set has not come in `historyHoldMs`, and says it held for it', () =>
		inAccount(
			'hist-lost',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				const download = Promise.reject(new Error('the media server answered 404'))
				download.catch(() => {})
				void socket.history(RECENT, { messages: olderThanLive(3), download })
				await settle(SYNC_TIMING.historyHoldMs - 1_000)
				expect(socket.closed).toBe(false)
				await settle(1_000 + SYNC_TIMING.pollMs * 2)
				const report = ran(await joined)
				expect(report).toMatchObject({ outcome: 'partial', ended: 'drained', counters: { historyStored: 0 } }) // the lost chunk shows in the outcome, not only in the line's `drain`
				expect(report.durationMs).toBeLessThan(SYNC_TIMING.historyHoldMs + 1_000)
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ run: 'partial', error: { code: 'upstream' }, drain: { history: { recentMs: expect.any(Number), counterMs: expect.any(Number), chunks: 1, sets: 0, pendingMs: expect.any(Number) } } })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('waits for any chunk in flight, not only RECENT\'s: a PUSH_NAME chunk after RECENT completed', () =>
		inAccount(
			'hist-push',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(3) })
				const download = Promise.withResolvers<void>()
				void socket.history(PUSH_NAME, { contacts: [{ id: ANN, notify: 'Ann Push' }], download: download.promise })
				await settle(SYNC_TIMING.quietMs + 5_000)
				expect(socket.closed).toBe(false) // RECENT ended, the counter is set and nothing arrives: only the chunk's download is in flight
				download.resolve()
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { historyStored: 3 } })
				expect(findContact(h.sql, [ANN])?.row.pushName).toBe('Ann Push')
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('takes INITIAL_STATUS_V3 as the first notification, so Baileys still runs its app-state sync and sets the counter', () =>
		inAccount(
			'hist-status',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(INITIAL_STATUS_V3, { lidPnMappings: [] })
				void socket.history(RECENT, { messages: olderThanLive(3) })
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { historyStored: 3 } })
				expect({ resyncs: socket.fullResyncs, counter: socket.creds.accountSyncCounter }).toEqual({ resyncs: 1, counter: 1 })
			},
			noGroupQuery,
		))

	it('runs to its deadline with no counter when a refused type is the first notification: Baileys goes online with no app-state sync', () =>
		inAccount(
			'hist-refused',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(FULL, { messages: olderThanLive(5) })
				void socket.history(RECENT, { messages: olderThanLive(3) })
				await settle(SYNC_TIMING.firstDeadlineMs)
				expect(ran(await joined)).toMatchObject({ outcome: 'partial', ended: 'deadline', counters: { historyStored: 3 } }) // RECENT is still stored: only FULL is refused
				expect({ resyncs: socket.fullResyncs, counter: socket.creds.accountSyncCounter }).toEqual({ resyncs: 0, counter: 0 })
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ drain: { history: { recentMs: expect.any(Number), counterMs: null, chunks: 1, sets: 1 } } })
			},
			noGroupQuery,
		))

	it('is not ended by RECENT\'s `complete` for a notification someone else sent', () =>
		inAccount(
			'hist-stranger',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				void h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				await socket.history(INITIAL_BOOTSTRAP) // the counter is set
				await socket.history(RECENT, { fromMe: false }) // Baileys emits `complete` for it and no set
				await settle(SYNC_TIMING.quietMs + 5_000)
				expect(socket.closed).toBe(false)
			},
			noGroupQuery,
		))

	it('runs to its 5-minute deadline and records `partial` when no history comes, though the counter is set by Baileys\' 20 s wait', () =>
		inAccount(
			'hist-none',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(SYNC_TIMING.deadlineMs + 5_000) // past the ordinary run's deadline, and the 20 s wait that sets the counter
				expect(socket.closed).toBe(false)
				expect(socket.creds.accountSyncCounter).toBe(1)
				await settle(SYNC_TIMING.firstDeadlineMs)
				const report = ran(await joined)
				expect(report).toMatchObject({ outcome: 'partial', ended: 'deadline', durationMs: SYNC_TIMING.firstDeadlineMs })
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ trigger: 'pairing', drain: { history: { recentMs: null, counterMs: expect.any(Number), chunks: 0, sets: 0, pendingMs: null } } }) // RECENT never came: the line says what it waited for
				expect(h.state()).toMatchObject({ lastOutcome: 'partial', running: null })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('does not end on INITIAL_BOOTSTRAP and the app-state sync alone, however quiet it is', () =>
		inAccount(
			'hist-bootstrap',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				void h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				await socket.history(INITIAL_BOOTSTRAP, { contacts: [{ id: ANN, name: 'Ann Saved' }] }) // the counter is set at once: nothing holds the app-state sync
				await settle(SYNC_TIMING.deadlineMs + 1_000)
				expect(socket.creds.accountSyncCounter).toBe(1)
				expect(socket.closed).toBe(false)
			},
			noGroupQuery,
		))

	it('ends after RECENT\'s `paused` too, when its last chunk is not the one at 100', () =>
		inAccount(
			'hist-paused',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(2), progress: 60 })
				await settle(60_000)
				expect(socket.closed).toBe(false) // Baileys waits 120 s for another chunk before it calls RECENT paused
				await settle(60_000 + SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained' })
			},
			noGroupQuery,
		))

	it('holds the cap for the whole connection, not for each partial map', () =>
		inAccount(
			'hist-cap',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				h.account.sync.historyMessageLimit = 4
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(3), progress: 50 })
				await settle(400) // a tick releases the first chunk as a map of its own
				void socket.history(RECENT, { messages: olderThanLive(6).slice(3), progress: 100 })
				await settle(SYNC_TIMING.quietMs + 500)
				const report = ran(await joined)
				expect(report.counters).toMatchObject({ historyStored: 4, historySkipped: 2, historyStopped: 'cap' })
				expect(listMessages(h.sql, { chatId: findChat(h.sql, [ANN])!.row.id, after: null, since: null, limit: 10 }).items).toHaveLength(4)
			},
			noGroupQuery,
		))

	it('stops a first sync\'s history at the pairing\'s limit less the reserve, 10,000 above the configured budget', () =>
		inAccount(
			'hist-budget',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(400) })
				await settle(SYNC_TIMING.quietMs + 500)
				const { counters } = ran(await joined)
				expect(counters.historyStopped).toBe('budget')
				expect(counters.historyStored).toBeGreaterThan(0)
				expect(counters.historyStored).toBeLessThan(400)
				expect(counters.historyStored + counters.historySkipped).toBe(400)
				expect(h.state().budgetRows).toBeLessThan(10_550) // 12,500 less the reserve, and the one write that passes the stop
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'pairing', budgetLimit: 12_500 })
			},
			{ paired: false, vars: { ROWS_BUDGET: '2500' }, seed: (sql) => {
				noGroupQuery.seed(sql)
				new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, budgetDay: new Date().toISOString().slice(0, 10), budgetRows: 9_000 }) // the day's rows so far: the 2,500 configured would refuse the run, and half of it would store nothing
			} },
		))

	it('stops an ordinary run\'s history at half the day\'s budget, so live messages keep the other half', () =>
		inAccount(
			'hist-budget-ordinary',
			async (h) => {
				const run = h.account.sync.run('alarm')
				await flush()
				const socket = h.wa.last
				socket.open()
				socket.startQueue()
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(400) })
				await settle(SYNC_TIMING.quietMs + 500)
				const { counters } = ran(await run)
				expect(counters.historyStopped).toBe('budget')
				expect(counters.historyStored).toBeGreaterThan(0)
				expect(counters.historyStored).toBeLessThan(400)
				expect(counters.historyStored + counters.historySkipped).toBe(400)
				expect(h.state().budgetRows).toBeLessThan(1_300) // half of 2,500, and the one write that passes the stop
			},
			{ vars: { ROWS_BUDGET: '2500' } },
		))
})

describe('what is not the first sync', () => {
	it('takes Baileys\' reconnection path for an account paired before history was on, so a late history chunk starts no full app-state resync', () =>
		inAccount('hist-legacy', async (h) => {
			const run = h.account.sync.run('alarm')
			await flush()
			const socket = h.wa.last
			expect(socket.creds.accountSyncCounter).toBe(1) // set on the socket's creds, not asked of WhatsApp
			socket.open()
			socket.startQueue()
			socket.queueSent()
			await settle(100)
			await socket.history(proto.HistorySync.HistorySyncType.PUSH_NAME, { contacts: [{ id: ANN, notify: 'Ann' }] })
			await settle(SYNC_TIMING.quietMs + 500)
			expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained' })
			expect(socket.fullResyncs).toBe(0)
			expect(new AuthStore(h.sql).loadCreds()?.accountSyncCounter).toBe(1) // the next `creds.update` saves the shared creds, the forced counter with them
			expect(savedCreds(h)).not.toHaveProperty('appStateOwed') // paired before history was on: owed nothing
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('waits for a history chunk in flight on an ordinary run too, and stores it', () =>
		inAccount('hist-ordinary', async (h) => {
			const run = h.account.sync.run('alarm')
			await flush()
			const socket = h.wa.last
			socket.open()
			socket.startQueue()
			socket.queueSent()
			await settle(100)
			const download = Promise.withResolvers<void>()
			void socket.history(RECENT, { messages: olderThanLive(3), download: download.promise })
			await settle(SYNC_TIMING.quietMs + 5_000)
			expect(socket.closed).toBe(false)
			download.resolve()
			await settle(SYNC_TIMING.quietMs + 500)
			expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { historyStored: 3 } })
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('lets an ordinary run go once a chunk\'s set is `historyHoldMs` late, well before its deadline', () =>
		inAccount('hist-ordinary-lost', async (h) => {
			const lines = captureLogs()
			const run = h.account.sync.run('alarm')
			await flush()
			const socket = h.wa.last
			socket.open()
			socket.startQueue()
			socket.queueSent()
			await settle(100)
			void socket.history(RECENT, { messages: olderThanLive(3), download: hang() })
			await settle(SYNC_TIMING.historyHoldMs + SYNC_TIMING.quietMs)
			const report = ran(await run)
			expect(report).toMatchObject({ outcome: 'partial', ended: 'drained', counters: { historyStored: 0 } })
			expect(report.durationMs).toBeLessThan(SYNC_TIMING.deadlineMs)
			const line = lines.findIndex((l) => l.kind === 'sync')
			expect(lines[line]).toMatchObject({ trigger: 'alarm', run: 'partial', consecutiveFailures: 0, error: { code: 'upstream', message: '1 history chunk(s) WhatsApp sent never arrived, and that history is lost' }, drain: { history: { chunks: 1, sets: 0, pendingMs: expect.any(Number) } } })
			expect(lines.methods[line]).toBe('error')
			const state = h.state()
			expect(state).toMatchObject({ lastOutcome: 'partial', consecutiveFailures: 0, lastError: { code: 'upstream' } })
			expect(state.nextSyncAt! - state.lastSuccessAt!).toBe(15 * 60_000) // the queue drained: fresh, and the next run one interval on, with no backoff
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('holds nothing for a history notification someone else sent, which Baileys never downloads', () =>
		inAccount('hist-ordinary-stranger', async (h) => {
			const run = h.account.sync.run('alarm')
			await flush()
			const socket = h.wa.last
			socket.open()
			socket.startQueue()
			socket.queueSent()
			await settle(100)
			void socket.history(RECENT, { fromMe: false, progress: 50 })
			await settle(SYNC_TIMING.quietMs + 1_000)
			expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained' })
			expect(socket.closed).toBe(true)
		}))

	it('leaves the counter alone for the connections pairing opens', () =>
		inAccount(
			'hist-counter',
			async (h) => {
				const started = h.account.session.start({ method: 'qr' })
				await flush()
				expect(h.wa.last.creds.accountSyncCounter).toBe(0)
				h.wa.last.offerQr('QR-1')
				await started
				h.wa.last.accept(JID)
				h.wa.last.close(DisconnectReason.restartRequired)
				await flush()
				expect(h.wa.last.creds.accountSyncCounter).toBe(0) // the reconnection awaits history
			},
			{ paired: false },
		))
})

describe('the app-state sync a cut first sync still owes', () => {
	const syncLine = (lines: ReturnType<typeof captureLogs>) => lines.find((l) => l.kind === 'sync')
	const lastSyncLine = (lines: ReturnType<typeof captureLogs>) => [...lines].reverse().find((l) => l.kind === 'sync')

	it('is cleared when the first sync\'s own app-state sync stores every collection', () =>
		inAccount(
			'appstate-first',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.shareAppStateKey()
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(3) })
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained' })
				expect(socket.calls.filter((c) => c === 'appState')).toHaveLength(1) // Baileys' own: the first sync makes no call of its own
				expect(storedAppStateComplete(h.sql)).toBe(true)
				expect(savedCreds(h)).not.toHaveProperty('appStateOwed')
				expect(syncLine(lines)).toMatchObject({ trigger: 'pairing', appState: { result: 'synced', triesLeft: APP_STATE.tries } })
				expect(syncLine(lines)).not.toHaveProperty('appState.ms')
			},
			noGroupQuery,
		))

	it('stays owed when the first sync\'s app-state sync parked every collection for want of the key', () =>
		inAccount(
			'appstate-first-parked',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, { messages: olderThanLive(3) })
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained' })
				expect(socket.fullResyncs).toBe(1)
				expect(savedCreds(h)?.appStateOwed).toBe(APP_STATE.tries)
				expect(syncLine(lines)).toMatchObject({ appState: { result: 'owed', triesLeft: APP_STATE.tries } })
			},
			noGroupQuery,
		))

	it('is called by the next run when the cut first sync\'s history comes again in the queue, before the flag, where Baileys starts no sync', () =>
		inAccount(
			'appstate-before-flag',
			async (h) => {
				await cutFirstSync(h)
				expect(savedCreds(h)?.appStateOwed).toBe(APP_STATE.tries)
				const lines = captureLogs()
				const { run, socket } = await alarmRun(h, async (queued) => {
					queued.shareAppStateKey()
					void queued.history(RECENT, { messages: olderThanLive(3) })
					await settle(100)
				})
				expect(socket.creds.accountSyncCounter).toBe(1) // the reconnection path, with no 20 s wait
				await settle(SYNC_TIMING.quietMs + 500)
				const report = ran(await run)
				expect(report).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { historyStored: 3 } })
				expect(report.durationMs).toBeLessThan(5_000)
				expect(socket.fullResyncs).toBe(1) // the run's own call
				expect(storedAppStateComplete(h.sql)).toBe(true)
				expect(savedCreds(h)).not.toHaveProperty('appStateOwed')
				expect(syncLine(lines)).toMatchObject({ trigger: 'alarm', run: 'ok', appState: { result: 'synced', triesLeft: APP_STATE.tries - 1, ms: expect.any(Number) } })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('is called by the next run when the first sync was cut during Baileys\' app-state sync, after the last chunk, and no history comes again', () =>
		inAccount(
			'appstate-after-last',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				const first = h.wa.last
				first.shareAppStateKey()
				first.queueSent()
				await settle(100)
				first.appStateGate = hang() // WhatsApp never answers the first sync's app-state query
				void first.history(RECENT, { messages: olderThanLive(3) })
				await settle(1_000)
				first.close(DisconnectReason.connectionClosed)
				await settle(100)
				expect(syncLine(lines)).toMatchObject({ trigger: 'pairing', run: 'failed', appState: { result: 'owed', triesLeft: APP_STATE.tries } })
				expect(storedAppStateComplete(h.sql)).toBe(false)
				expect(vi.getTimerCount()).toBe(0) // WhatsApp's close rejected the query in flight; a close of the service's own is the `cut` test's
				const { run, socket } = await alarmRun(h) // no notification, no key share: the creds kept the key
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained' })
				expect(socket.fullResyncs).toBe(1)
				expect(savedCreds(h)).not.toHaveProperty('appStateOwed')
				expect(lastSyncLine(lines)).toMatchObject({ trigger: 'alarm', appState: { result: 'synced', triesLeft: APP_STATE.tries - 1 } })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('is not called without the phone\'s app-state key, spends no try, and leaves the run `ok` with no backoff', () =>
		inAccount(
			'appstate-no-keys',
			async (h) => {
				await cutFirstSync(h)
				const lines = captureLogs()
				const { run, socket } = await alarmRun(h)
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained' })
				expect(socket.calls).not.toContain('appState')
				expect(savedCreds(h)?.appStateOwed).toBe(APP_STATE.tries)
				expect(syncLine(lines)).toMatchObject({ run: 'ok', consecutiveFailures: 0, appState: { result: 'noKeys', triesLeft: APP_STATE.tries } })
				const state = h.state()
				expect(state.nextSyncAt! - state.lastSuccessAt!).toBe(15 * 60_000)
				const later = await alarmRun(h, (queued) => queued.shareAppStateKey()) // the key share arrives with a later queue
				await settle(SYNC_TIMING.quietMs + 500)
				await later.run
				expect(savedCreds(h)).not.toHaveProperty('appStateOwed')
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('gives up after `APP_STATE.tries` runs whose call left a collection parked, and the run after them calls nothing', () =>
		inAccount(
			'appstate-bound',
			async (h) => {
				await cutFirstSync(h)
				const lines = captureLogs()
				for (let left = APP_STATE.tries - 1; left >= 0; left--) {
					const { run } = await alarmRun(h, (queued) => {
						queued.shareAppStateKey()
						queued.parked = ['regular']
					})
					await settle(SYNC_TIMING.quietMs + 500)
					expect(ran(await run)).toMatchObject({ outcome: 'ok', ended: 'drained' })
					expect(lastSyncLine(lines)).toMatchObject({ run: 'ok', consecutiveFailures: 0, appState: { result: 'incomplete', triesLeft: left } })
					expect(vi.getTimerCount()).toBe(0)
				}
				expect(savedCreds(h)).not.toHaveProperty('appStateOwed')
				const { run, socket } = await alarmRun(h)
				await settle(SYNC_TIMING.quietMs + 500)
				await run
				expect(socket.calls).not.toContain('appState')
				expect(lastSyncLine(lines)).not.toHaveProperty('appState')
			},
			noGroupQuery,
		))

	it('reports a call WhatsApp refused as `failed`, with the try spent and the run `ok`', () =>
		inAccount(
			'appstate-failed',
			async (h) => {
				await cutFirstSync(h)
				const lines = captureLogs()
				const { run } = await alarmRun(h, (queued) => {
					queued.shareAppStateKey()
					queued.sendNode = fail('Connection Closed')
				})
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await run)).toMatchObject({ outcome: 'ok' })
				expect(syncLine(lines)).toMatchObject({ run: 'ok', appState: { result: 'failed', triesLeft: APP_STATE.tries - 1, ms: expect.any(Number) } })
				expect(savedCreds(h)?.appStateOwed).toBe(APP_STATE.tries - 1)
			},
			noGroupQuery,
		))

	it('spends the try before the call, holds the run for it up to `APP_STATE.holdMs`, and reports a call still in flight as `cut`', () =>
		inAccount(
			'appstate-cut',
			async (h) => {
				await cutFirstSync(h)
				const lines = captureLogs()
				const { run, socket } = await alarmRun(h, (queued) => {
					queued.shareAppStateKey()
					queued.appStateGate = hang()
				})
				expect(savedCreds(h)?.appStateOwed).toBe(APP_STATE.tries - 1) // written before any `creds.update`: a deploy that kills the run now still spends it
				await settle(SYNC_TIMING.quietMs + 5_000)
				expect(socket.closed).toBe(false)
				await settle(APP_STATE.holdMs)
				const report = ran(await run)
				expect(report).toMatchObject({ outcome: 'ok', ended: 'drained' })
				expect(report.durationMs).toBeLessThan(APP_STATE.holdMs + SYNC_TIMING.quietMs + 1_000)
				expect(syncLine(lines)).toMatchObject({ appState: { result: 'cut', triesLeft: APP_STATE.tries - 1, ms: expect.any(Number) } })
				expect(vi.getTimerCount()).toBe(0) // the query in flight was answered empty at the end
			},
			noGroupQuery,
		))

	it('is not called with less than the hold left before the deadline', () =>
		inAccount(
			'appstate-late',
			async (h) => {
				await cutFirstSync(h)
				h.account.sync.timing = { ...SYNC_TIMING, deadlineMs: APP_STATE.holdMs - 1 }
				const lines = captureLogs()
				const { run, socket } = await alarmRun(h, (queued) => queued.shareAppStateKey())
				await settle(SYNC_TIMING.quietMs + 500)
				await run
				expect(socket.calls).not.toContain('appState')
				expect(syncLine(lines)).toMatchObject({ appState: { result: 'late', triesLeft: APP_STATE.tries } })
			},
			noGroupQuery,
		))

	it('stays owed, for the next run to settle, when the write that clears it fails', () =>
		inAccount(
			'appstate-settle-throws',
			async (h) => {
				await cutFirstSync(h)
				const lines = captureLogs()
				const { run } = await alarmRun(h, (queued) => queued.shareAppStateKey())
				expect(storedAppStateComplete(h.sql)).toBe(true)
				vi.spyOn(AuthStore.prototype, 'saveCreds').mockImplementation(() => {
					throw new Error('database full')
				})
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await run)).toMatchObject({ outcome: 'ok' })
				vi.restoreAllMocks()
				expect(syncLine(lines)).toMatchObject({ appState: { result: 'incomplete', triesLeft: APP_STATE.tries - 1 } })
				expect(savedCreds(h)?.appStateOwed).toBe(APP_STATE.tries - 1)
			},
			noGroupQuery,
		))

	it('costs the already paired account nothing: no write, no call and no hold', () =>
		inAccount('appstate-legacy', async (h) => {
			const lines = captureLogs()
			const saves = vi.spyOn(AuthStore.prototype, 'saveCreds')
			const { run, socket } = await alarmRun(h)
			await settle(SYNC_TIMING.quietMs + 500)
			const report = ran(await run)
			expect(report).toMatchObject({ outcome: 'ok', ended: 'drained' })
			expect(report.durationMs).toBeLessThan(SYNC_TIMING.quietMs + 1_000)
			expect(socket.calls).not.toContain('appState')
			expect(syncLine(lines)).not.toHaveProperty('appState')
			expect(saves).toHaveBeenCalledTimes(1) // the open's `creds.update`, as before history was on
			expect(vi.getTimerCount()).toBe(0)
		}))
})

describe('app state\'s chat updates: archive, pin, mute and marked unread', () => {
	it('are stored from the first sync, for chats of the first chunk and of a chunk after the app-state sync; one for a chat no chunk brings is counted, not created', () =>
		inAccount(
			'appstate-chats-first',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.shareAppStateKey()
				socket.appStateMutations = [archive(ANN), mute(ANN), pin(BOB), markedUnread(BOB), archive(GROUP)]
				socket.queueSent()
				await settle(100)
				void socket.history(INITIAL_BOOTSTRAP, { chats: [chat({ id: ANN })] })
				await settle(1_000)
				expect(socket.creds.accountSyncCounter).toBe(1) // the app-state sync, and its mutations, are done before the chunk that brings BOB
				void socket.history(RECENT, { chats: [chat({ id: BOB })], messages: olderThanLive(1) })
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { unknownChats: 1, failures: 0 } })
				expect(findChat(h.sql, [ANN])?.row).toMatchObject({ archived: true, mutedUntil: MUTE_UNTIL, pinnedAt: null })
				expect(findChat(h.sql, [BOB])?.row).toMatchObject({ archived: false, pinnedAt: PIN_AT, unreadCount: 1 })
				expect(findChat(h.sql, [GROUP])).toBeNull()
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('are stored with the chunk that brings their chat, before the run ends, and a live change after it stands', () =>
		inAccount(
			'appstate-chats-midrun',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.shareAppStateKey()
				socket.appStateMutations = [archive(BOB), markedUnread(BOB)]
				socket.queueSent()
				await settle(100)
				void socket.history(INITIAL_BOOTSTRAP, { chats: [chat({ id: ANN })] })
				await settle(1_000)
				expect(socket.creds.accountSyncCounter).toBe(1) // the mutations are held: no chunk has brought BOB
				void socket.history(RECENT, { chats: [chat({ id: BOB })], messages: olderThanLive(1) })
				await settle(500)
				expect(socket.closed).toBe(false)
				expect(findChat(h.sql, [BOB])?.row).toMatchObject({ archived: true, unreadCount: 1 }) // in the store while the socket is open, so a cut from here loses nothing
				processSyncAction(unarchive(BOB), socket.ev, { id: ME })
				processSyncAction(markedRead(BOB), socket.ev, { id: ME })
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { unknownChats: 0, failures: 0 } })
				expect(findChat(h.sql, [BOB])?.row).toMatchObject({ archived: false, unreadCount: 0 })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('are stored from the call a run makes for a cut first sync, for chats stored long before', () =>
		inAccount(
			'appstate-chats-owed',
			async (h) => {
				await cutFirstSync(h)
				store(h.sql, { 'chats.upsert': [chat({ id: ANN }), chat({ id: BOB })] })
				const answer = Promise.withResolvers<void>()
				const { run, socket } = await alarmRun(h, (queued) => {
					queued.shareAppStateKey()
					queued.appStateMutations = [archive(ANN), pin(ANN), mute(BOB), markedUnread(BOB)]
					queued.appStateGate = answer.promise
				})
				void socket.liveMessage('messages.upsert', upsert(message({ id: 'L1', chat: BOB, at: 1000, text: 'arrives as the answer does' }))['messages.upsert']) // its buffered function is running when the mutations come
				answer.resolve()
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await run)).toMatchObject({ outcome: 'ok', counters: { unknownChats: 0, failures: 0 } })
				expect(socket.fullResyncs).toBe(1)
				expect(findChat(h.sql, [ANN])?.row).toMatchObject({ archived: true, pinnedAt: PIN_AT })
				expect(findChat(h.sql, [BOB])?.row).toMatchObject({ mutedUntil: MUTE_UNTIL, unreadCount: 1, lastMessageAt: (T0 + 1000) * 1000 })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('are left to Baileys on a socket that owes nothing, as before: one held for a chat its buffer lacks is dropped at the end', () =>
		inAccount('appstate-chats-legacy', async (h) => {
			store(h.sql, { 'chats.upsert': [chat({ id: ANN })] })
			const { run } = await alarmRun(h, (queued) => {
				processSyncAction(archive(ANN), queued.ev, { id: ME }, { accountSettings: { unarchiveChats: false } }) // while the queue buffers
			})
			await settle(SYNC_TIMING.quietMs + 500)
			expect(ran(await run)).toMatchObject({ outcome: 'ok', counters: { unknownChats: 0 } })
			expect(findChat(h.sql, [ANN])?.row.archived).toBe(false)
			expect(vi.getTimerCount()).toBe(0)
		}))
})

describe('the session tells when a pairing completes', () => {
	it('on the open connection, not when the phone merely accepted and the account is then logged out', () =>
		inAccount(
			'hist-linked',
			async (h) => {
				const linked = vi.fn()
				h.account.session.onLinked(linked)
				const started = h.account.session.start({ method: 'qr' })
				await flush()
				h.wa.last.offerQr('QR-1')
				await started
				h.wa.last.accept(JID)
				const loggedOut = h.account.execute('auth.logout', { force: true }, PAGES_CALLER)
				await settle(CONNECT_WAIT_MS + 1_000) // the unlink finds no open connection and, forced, gives up
				await loggedOut
				expect(linked).not.toHaveBeenCalled()
				const again = h.account.session.start({ method: 'qr' })
				await flush()
				h.wa.last.offerQr('QR-2')
				await again
				h.wa.last.accept(JID)
				h.wa.last.close(DisconnectReason.restartRequired)
				await flush()
				h.wa.last.open()
				await flush()
				expect(linked).toHaveBeenCalledTimes(1)
			},
			{ paired: false },
		))
})
