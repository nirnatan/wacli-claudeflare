import { DisconnectReason, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../src/db/sql'
import { nextAttemptAfterBudget } from '../src/wa/budget'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { archive, chat, markedUnread, message, mute } from './fixtures/events'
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
	h.wa.last.startQueue()
}

const noGroupQuery = { paired: false, seed: (sql: Sql) => new GroupFetchStore(sql).record(Date.now(), ANSWERED) }

const CHATS = Array.from({ length: 1_000 }, (_v, i) => `1555${String(1_000_000 + i)}@s.whatsapp.net`)
const BROUGHT = 400 // chats the history brings; app state names all 1,000
const CHUNKS = 20

/** A first sync of 20 history chunks bringing 400 chats and 2,400 messages, with 3,000 app-state updates of which 1,800 name a chat no chunk brings. */
async function firstSync(h: Harness) {
	await pair(h)
	const socket = h.wa.last
	const joined = h.account.sync.run('command')
	socket.shareAppStateKey()
	socket.appStateMutations = CHATS.flatMap((jid) => [archive(jid), mute(jid), markedUnread(jid)])
	socket.queueSent()
	await settle(100)
	const before = h.account.sql.counts.read
	const perChunk = BROUGHT / CHUNKS
	for (let c = 0; c < CHUNKS && !socket.closed; c++) {
		const chats = CHATS.slice(c * perChunk, (c + 1) * perChunk)
		void socket.history(c === CHUNKS - 1 ? RECENT : INITIAL_BOOTSTRAP, {
			chats: chats.map((id) => chat({ id })),
			messages: chats.flatMap((jid, i) => Array.from({ length: 6 }, (_v, m) => message({ id: `H${c}-${i}-${m}`, chat: jid, at: m, text: `history ${m}` }))),
		})
		await settle(2_000) // eight ticks: Baileys' flushes and ours make several maps a chunk
	}
	await settle(SYNC_TIMING.quietMs + 500)
	return { report: await joined, reads: () => h.account.sql.counts.read - before, socket }
}

describe('what a first sync reads', () => {
	it('reads a small multiple of what it stores, however many app-state updates wait for a chat no chunk brings', () =>
		inAccount(
			'reads-first-sync',
			async (h) => {
				const { report, reads } = await firstSync(h)
				expect(ran(report)).toMatchObject({ outcome: 'ok', counters: { historyStored: 2_400, unknownChats: 1_800, failures: 0 } })
				expect(ran(report).counters.rowsRead).toBeGreaterThan(reads()) // the run's own count, from its start, which the line carries
				expect(reads()).toBe(48_768) // about 9 a message, update and chat; judging every held update after every map read 17,911,808
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))

	it('stops a run whose reads pass its bound at the next look, after writing what it holds, and waits for the reset', () =>
		inAccount(
			'reads-bound',
			async (h) => {
				const logs = captureLogs()
				h.account.sync.readsLimit = 10_000
				const { report, reads, socket } = await firstSync(h)
				const { counters } = ran(report)
				expect(report).toMatchObject({ ok: true, result: { outcome: 'partial', ended: 'reads' } })
				expect(logs.find((line) => line.kind === 'sync')).toMatchObject({ run: 'partial', ended: 'reads', outcome: 'error', counters: { rowsRead: counters.rowsRead }, error: { code: 'budget', message: 'the run read more rows than a run may and stopped itself, to keep the day\'s read allowance' }, drain: { history: { chunks: 4, sets: 4 } } })
				expect(counters.rowsRead).toBe(25_945) // the first look at or past 10,000: what is read between two looks, a map and its settle, can carry a run well past its bound
				expect(reads()).toBeLessThan(counters.rowsRead) // the run counts from its start, before the pairing's reads this test leaves out
				expect(socket.closed).toBe(true)
				expect(h.state()).toMatchObject({ lastOutcome: 'partial', consecutiveFailures: 0, lastError: { code: 'budget' }, nextSyncAt: nextAttemptAfterBudget(Date.now()) })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		))
})
