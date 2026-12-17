import { DisconnectReason, proto } from 'baileys'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Sql } from '../src/db/sql'
import { realConsole } from '../src/log'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import { archive, chat, markedUnread, message, mute } from './fixtures/events'
import { ANSWERED, flush, JID } from './helpers'
import { inAccount, ran, settle } from './sync-helpers'
import type { Harness } from './sync-helpers'

const { INITIAL_BOOTSTRAP, RECENT } = proto.HistorySync.HistorySyncType

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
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

describe('what a first sync reads', () => {
	it('reads a small multiple of what it stores, however many app-state updates wait for a chat no chunk brings', () =>
		inAccount(
			'reads-first-sync',
			async (h) => {
				await pair(h)
				const socket = h.wa.last
				const joined = h.account.sync.run('command')
				socket.shareAppStateKey()
				socket.appStateMutations = CHATS.flatMap((jid) => [archive(jid), mute(jid), markedUnread(jid)])
				socket.queueSent()
				await settle(100)
				const before = h.account.sql.counts.read
				const perChunk = BROUGHT / CHUNKS
				for (let c = 0; c < CHUNKS; c++) {
					const chats = CHATS.slice(c * perChunk, (c + 1) * perChunk)
					const last = c === CHUNKS - 1
					void socket.history(last ? RECENT : INITIAL_BOOTSTRAP, {
						chats: chats.map((id) => chat({ id })),
						messages: chats.flatMap((jid, i) => Array.from({ length: 6 }, (_v, m) => message({ id: `H${c}-${i}-${m}`, chat: jid, at: m, text: `history ${m}` }))),
					})
					await settle(2_000) // eight ticks: Baileys' flushes and ours make several maps a chunk
				}
				await settle(SYNC_TIMING.quietMs + 500)
				const result = ran(await joined)
				const reads = h.account.sql.counts.read - before
				expect({ reads, maps: result.drain?.maps, stored: result.counters.historyStored, unknown: result.counters.unknownChats }).toEqual({})
				expect(result).toMatchObject({ outcome: 'ok', counters: { failures: 0 } })
				expect(vi.getTimerCount()).toBe(0)
			},
			noGroupQuery,
		), 120_000)
})
