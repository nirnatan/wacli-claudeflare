import { DisconnectReason, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../src/db/sql'
import { findChat } from '../src/store/chats'
import { findContact } from '../src/store/contacts'
import { listMessages } from '../src/store/messages'
import { AuthStore } from '../src/wa/auth-store'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { SETTLE_MS } from '../src/wa/connection'
import { CONNECT_WAIT_MS } from '../src/wa/session'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { ALL_SCOPES } from '../src/scopes'
import { ANN, chat, message, T0, upsert } from './fixtures/events'
import { ANSWERED, captureLogs, flush, JID } from './helpers'
import { inAccount, ran, settle } from './sync-helpers'
import type { Harness } from './sync-helpers'

const { INITIAL_BOOTSTRAP, RECENT } = proto.HistorySync.HistorySyncType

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
				expect(sync).toMatchObject({ trigger: 'pairing', run: 'ok', ended: 'drained', counters: { historyStored: 3 }, drain: { history: { recentMs: expect.any(Number), counterMs: expect.any(Number), recentChunkMs: null } } })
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

	it('runs to its deadline, and says which chunk it waited for, when the chunk that completed RECENT fails to download', () =>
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
				await settle(SYNC_TIMING.firstDeadlineMs)
				expect(ran(await joined)).toMatchObject({ outcome: 'partial', ended: 'deadline', counters: { historyStored: 0 } })
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ drain: { history: { recentMs: expect.any(Number), counterMs: expect.any(Number), recentChunkMs: expect.any(Number) } } })
				expect(vi.getTimerCount()).toBe(0)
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
				expect(lines.find((l) => l.kind === 'sync')).toMatchObject({ trigger: 'pairing', drain: { history: { recentMs: null, counterMs: expect.any(Number), recentChunkMs: null } } }) // RECENT never came: the line says what it waited for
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

	it('stops history at half the day\'s budget, so live messages keep the other half', () =>
		inAccount(
			'hist-budget',
			async (h) => {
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
				expect(h.state().budgetRows).toBeLessThan(1_300) // half of 2,500, and the one write that passes the stop
			},
			{ ...noGroupQuery, vars: { ROWS_BUDGET: '2500' } },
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
			expect(vi.getTimerCount()).toBe(0)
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
				const loggedOut = h.account.execute('auth.logout', { force: true }, ALL_SCOPES)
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
