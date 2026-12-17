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
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'pairing', budgetLimit: 90_000, drain: { history: { chunks: CHUNKS, sets: CHUNKS } } })
				expect(report.counters.rowsWritten).toBe(56_753) // about 5 a contact and 7 a history message; production adds what the fake does not write, such as a Signal session row a message
				expect(h.state().budgetRows).toBe(56_758) // the day's: the run and the pairing before it, under the ordinary 70,000 less the reserve, so the day's later runs still connect
				expect(report.counters.rowsRead).toBe(191_225) // about 21 a contact, as `test/sync-writes.test.ts` measures, and 10 a history message: a sixth of a run's bound
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		), 120_000)

	it('keeps an ordinary run\'s history to half the day\'s budget, which the address book has already spent', () =>
		inAccount('pairing-budget-ordinary', async (h) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			const { contacts } = await replay(h, socket, () => void socket.resyncAppState(ALL_WA_PATCH_NAMES, false))
			const report = ran(await run)
			expect(contacts).toBe(CONTACTS)
			expect(report).toMatchObject({ outcome: 'ok', counters: { historyStored: 0, historySkipped: MESSAGES, historyStopped: 'budget', failures: 0 } })
		}), 120_000)

	it('connects a first sync that the configured budget would refuse, while the pairing\'s limit leaves the reserve', () =>
		inAccount(
			'pairing-budget-start',
			async (h) => {
				const socket = await pair(h)
				const joined = h.account.sync.run('command')
				socket.queueSent()
				await settle(100)
				void socket.history(RECENT, chunk(0))
				await settle(SYNC_TIMING.quietMs + 500)
				expect(ran(await joined)).toMatchObject({ outcome: 'ok', ended: 'drained' }) // 1,000 of the configured 70,000 left, under the reserve; 21,000 of the pairing's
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
				expect(lines.find((line) => line.kind === 'sync')).toMatchObject({ trigger: 'pairing', run: 'skipped', budgetLimit: 90_000, error: { code: 'budget', message: expect.stringContaining('of today\'s 90000 budget rows are left') } })
				expect(h.state()).toMatchObject({ lastOutcome: 'skipped', lastError: { code: 'budget' } })
			},
			spent(88_500),
		))
})
