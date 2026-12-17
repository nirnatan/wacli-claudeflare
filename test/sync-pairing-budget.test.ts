import { ALL_WA_PATCH_NAMES, DisconnectReason, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../src/db/sql'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'
import type { FakeSocket } from './fake-whatsapp'
import { chat, message, savedContact } from './fixtures/events'
import { ANSWERED, captureLogs, flush, JID } from './helpers'
import { inAccount, openQueue, ran, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'

const { INITIAL_BOOTSTRAP, RECENT } = proto.HistorySync.HistorySyncType

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const CONTACTS = 7_860 // the owner's saved contacts: the production run of 2026-12-17 brought 7,857
const CHATS = 400
const MESSAGES = 2_500 // `HISTORY_MESSAGE_LIMIT`, so the cap stores every one
const CHUNKS = 10
const contactOf = (i: number) => savedContact(`1555${String(3_000_000 + i)}@s.whatsapp.net`, `${80_000_000_000_000 + i}@lid`, `Contact ${i}`)
const chatJid = (i: number) => `1555${String(2_000_000 + i)}@s.whatsapp.net`

/** One chunk of the history: 40 chats and 250 messages spread over them. */
const chunk = (c: number) => {
	const perChunk = CHATS / CHUNKS
	const chats = Array.from({ length: perChunk }, (_v, i) => chatJid(c * perChunk + i))
	return {
		chats: chats.map((id) => chat({ id })),
		messages: Array.from({ length: MESSAGES / CHUNKS }, (_v, m) => message({ id: `H${c}-${m}`, chat: chats[m % perChunk], at: m, text: `history ${c} ${m}` })),
	}
}

/** The user scans the code and the phone accepts: the reconnection pairing needs becomes the first sync. */
async function pair(h: Harness): Promise<FakeSocket> {
	const started = h.account.session.start({ method: 'qr' })
	await flush()
	h.wa.last.offerQr('QR-1')
	await started
	h.wa.last.accept(JID)
	h.wa.last.close(DisconnectReason.restartRequired)
	await flush()
	h.wa.last.open()
	await flush()
	h.wa.last.startQueue()
	return h.wa.last
}

/**
 * The address book lands before the history, the order that hurts: the first chunk's download waits until the app-state sync has stored every
 * contact, then the chunks follow one by one. `contactsFirst` starts the app-state sync where the socket's path does not.
 */
async function replay(h: Harness, socket: FakeSocket, contactsFirst: () => void) {
	socket.shareAppStateKey()
	socket.appStateMutations = Array.from({ length: CONTACTS }, (_v, i) => contactOf(i))
	socket.queueSent()
	await settle(100)
	let release = () => {}
	void socket.history(INITIAL_BOOTSTRAP, { ...chunk(0), download: new Promise((resolve) => (release = resolve)) })
	contactsFirst()
	await settle(5_000)
	const contacts = h.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM contacts')[0]?.n
	release()
	for (let c = 1; c < CHUNKS; c++) {
		void socket.history(c === CHUNKS - 1 ? RECENT : INITIAL_BOOTSTRAP, chunk(c))
		await settle(1_000)
	}
	await settle(SYNC_TIMING.quietMs + 500)
	return { contacts }
}

const noGroupQuery = { paired: false, seed: (sql: Sql) => new GroupFetchStore(sql).record(Date.now(), ANSWERED) }

/** An account not yet paired whose day has already counted `rows`. */
const spent = (rows: number) => ({
	...noGroupQuery,
	seed: (sql: Sql) => {
		noGroupQuery.seed(sql)
		new SyncStateStore(sql).save({ ...INITIAL_SYNC_STATE, budgetDay: new Date().toISOString().slice(0, 10), budgetRows: rows })
	},
})

describe('a pairing of the owner\'s size', () => {
	it('stores the address book and every history message in one first sync, inside the pairing\'s limit', () =>
		inAccount(
			'pairing-budget-replay',
			async (h) => {
				const lines = captureLogs()
				const socket = await pair(h)
				const joined = h.account.sync.run('command')
				const { contacts } = await replay(h, socket, () => {}) // the first chunk starts Baileys' own app-state sync
				const report = ran(await joined)
				expect(contacts).toBe(CONTACTS)
				expect(report).toMatchObject({ outcome: 'ok', ended: 'drained', counters: { historyStored: MESSAGES, historySkipped: 0, historyStopped: null, failures: 0 } })
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'pairing', budgetLimit: 80_000, drain: { history: { chunks: CHUNKS, sets: CHUNKS } } })
				expect(report.counters.rowsWritten).toBe(56_753) // about 5 a contact and 7 a history message; production adds what the fake does not write, such as a Signal session row a message
				expect(h.state().budgetRows).toBe(56_758) // the day's: the run and the pairing before it, under the ordinary 70,000 less the reserve, so the day's later runs still connect
				expect(report.counters.rowsRead).toBe(191_225) // about 21 a contact, as `test/sync-writes.test.ts` measures, and 10 a history message: a sixth of a run's bound
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		), 120_000)

	it('keeps history to half the day\'s budget on a run that owes no first sync, after an address book has spent that half', () =>
		inAccount('pairing-budget-ordinary', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			const { contacts } = await replay(h, socket, () => void socket.resyncAppState(ALL_WA_PATCH_NAMES, false))
			const report = ran(await run)
			expect(contacts).toBe(CONTACTS)
			expect(report).toMatchObject({ outcome: 'ok', counters: { historyStored: 0, historySkipped: MESSAGES, historyStopped: 'budget', failures: 0 } })
		}), 120_000)

	it('stores the history a cut first sync\'s next run receives before the flag, though the day has passed half its budget', () =>
		inAccount(
			'pairing-budget-owed',
			async (h) => {
				const pairing = await pair(h)
				pairing.close(DisconnectReason.connectionClosed) // a deploy or a close cuts the first sync before any history
				await settle(100)
				const lines = captureLogs()
				const run = h.account.sync.run('alarm')
				await flush()
				const socket = h.wa.last
				socket.open()
				socket.startQueue()
				void socket.history(INITIAL_BOOTSTRAP, chunk(0)) // the chunks WhatsApp had not had a receipt for, in the queue
				await settle(100)
				void socket.history(RECENT, chunk(1))
				await settle(100)
				socket.queueSent()
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await run)).toMatchObject({ outcome: 'ok', counters: { historyStored: 2 * MESSAGES / CHUNKS, historySkipped: 0, historyStopped: null } })
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'alarm', budgetLimit: 70_000, appState: { result: 'noKeys' } }) // the run's own stop stays the ordinary one
			},
			spent(40_000), // the address book the cut first sync stored: half of 70,000 would leave history nothing
		))

	it('stores a chunk that arrives while the pairing\'s run closes its socket by the pairing\'s rule, not the half', () =>
		inAccount(
			'pairing-budget-after-done',
			async (h) => {
				const socket = await pair(h)
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				const download = Promise.withResolvers<void>()
				socket.closeWs = async () => {
					download.resolve() // the download ends in the close that `end()` awaits, after the run was done
					await flush()
				}
				void socket.history(RECENT, { ...chunk(0), download: download.promise })
				await settle(SYNC_TIMING.historyHoldMs + SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'partial', counters: { historyStored: 0 } }) // the run counted the chunk lost
				await flush()
				expect(h.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n).toBe(MESSAGES / CHUNKS)
			},
			spent(40_000),
		))

	it('stops a first sync after the map that passes the pairing\'s limit, a whole history set over it', () =>
		inAccount(
			'pairing-budget-stop',
			async (h) => {
				const lines = captureLogs()
				const socket = await pair(h)
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				const chats = Array.from({ length: 2_000 }, (_v, i) => chatJid(CHATS + i))
				void socket.history(RECENT, { chats: chats.map((id) => chat({ id })), messages: chats.slice(0, 500).map((id, m) => message({ id: `BIG-${m}`, chat: id, at: m, text: `history ${m}` })) })
				await settle(SYNC_TIMING.quietMs + 500)
				const report = ran(await joined)
				expect(report).toMatchObject({ outcome: 'partial', ended: 'budget', counters: { historyStored: 0, historySkipped: 500, historyStopped: 'budget' } }) // the chats come first and pass history's bound
				expect(report.counters.rowsWritten).toBe(8_003) // the set's 2,000 new chats, about 4 rows each, written whole: the stop is judged after the map
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'pairing', ended: 'budget', budgetLimit: 80_000 })
				expect(h.state().budgetRows).toBe(85_008) // 5,008 past the limit; a set that starts just under it passes it by its whole size
			},
			spent(77_000),
		))

	it('connects a first sync that the configured budget would refuse, and reports the pairing\'s limit while it runs', () =>
		inAccount(
			'pairing-budget-start',
			async (h) => {
				const socket = await pair(h)
				const joined = h.account.sync.run('command')
				expect(h.account.sync.status().budget).toMatchObject({ limit: 80_000 })
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, chunk(0))
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained' }) // 1,000 of the configured 70,000 left, under the reserve; 11,000 of the pairing's
				expect(h.account.sync.status().budget).toMatchObject({ limit: 70_000, left: 0 }) // after it, the day's later runs are skipped until the reset
			},
			spent(69_000),
		))

	it('refuses a first sync with less than the reserve left of the pairing\'s limit', () =>
		inAccount(
			'pairing-budget-refused',
			async (h) => {
				const lines = captureLogs()
				await pair(h)
				await settle(10)
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'pairing', run: 'skipped', budgetLimit: 80_000, error: { code: 'budget', message: expect.stringContaining('of today\'s 80000 budget rows are left') } })
				expect(h.state()).toMatchObject({ lastOutcome: 'skipped', lastError: { code: 'budget' } })
			},
			spent(78_500),
		))
})
