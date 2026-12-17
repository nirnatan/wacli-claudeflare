import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureChat } from '../src/store/chats'
import type { ServiceCreds } from '../src/wa/app-state'
import { AuthStore } from '../src/wa/auth-store'
import { GroupFetchStore } from '../src/wa/group-fetch'
import { SYNC_TIMING } from '../src/wa/sync-run'
import type { Contact } from 'baileys'
import { archive, run as ingestMap, savedContact } from './fixtures/events'
import { ANSWERED, captureLogs, JID, linkedCreds, withStore } from './helpers'
import { inAccount, openQueue, ran, settle, startRun } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const CONTACTS = 7_860 // saved contacts with a LID: the production run of 2026-12-17 brought 7,857 and 7,864 mappings
const STORED = 400 // chats the store already holds
const UPDATES = 268 // archive updates, every third chat: 134 stored, 134 not
const chatJid = (i: number) => `1555${String(2_000_000 + i)}@s.whatsapp.net`
const contactOf = (i: number) => savedContact(`1555${String(3_000_000 + i)}@s.whatsapp.net`, `${80_000_000_000_000 + i}@lid`, `Contact ${i}`)

/**
 * A paired account that still owes its app-state sync, with 400 chats, on an ordinary run where Baileys resyncs a collection on its own, as a
 * `server_sync` notification makes it (`Socket/messages-recv.js` about 827-833), from scratch and with `isInitialSync` false. The flag never comes,
 * as on production. Every mutation reaches `ev.process` alone, as on production: Baileys emits each `lid-mapping.update`, which it does not buffer,
 * straight to the handler, and the look that follows every map flushes what the buffer held, so the rest of the loop finds nothing buffering.
 */
const contactSync = (name: string) =>
	inAccount(
		name,
		async (h) => {
			const lines = captureLogs()
			const { run } = await startRun(h)
			await openQueue(h)
			const socket = h.wa.last
			socket.appStateMutations = [...Array.from({ length: CONTACTS }, (_v, i) => contactOf(i)), ...Array.from({ length: UPDATES }, (_v, i) => archive(chatJid(i * 3)))]
			let answer = () => {}
			socket.appStateGate = new Promise((resolve) => (answer = resolve))
			const synced = socket.resyncAppState(['critical_unblock_low'], false)
			await settle(1_000)
			answer()
			await settle(SYNC_TIMING.quietWithoutFlagMs + 1_000)
			await synced
			const count = (query: string) => h.sql.all<{ n: number }>(query)[0]?.n
			return {
				report: ran(await run),
				line: lines.find((line) => line.kind === 'sync') as { drain: { maps: number; mapEvents: Record<string, number> }; appState: unknown; outcome: string } | undefined,
				contacts: count('SELECT COUNT(*) AS n FROM contacts'),
				mappings: count("SELECT COUNT(*) AS n FROM signal_keys WHERE type = 'lid-mapping'"),
				archived: count('SELECT COUNT(*) AS n FROM chats WHERE archived = 1'),
				timers: vi.getTimerCount(),
			}
		},
		{
			paired: false,
			seed: (sql) => {
				const store = new AuthStore(sql)
				const creds: ServiceCreds = { ...linkedCreds(JID), appStateOwed: 2, myAppStateKeyId: 'AAAAAA==' }
				store.saveCreds(creds)
				store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
				new GroupFetchStore(sql).record(Date.now(), ANSWERED)
				for (let i = 0; i < STORED; i++) ensureChat(sql, [chatJid(i)], 1)
			},
		},
	)

describe('what an app-state contact sync writes and reads', () => {
	it('stores every saved contact and its mapping in five rows, one map per event', async () => {
		const { report, line, contacts, mappings, archived, timers } = await contactSync('writes-contact-sync')
		expect(report).toMatchObject({ outcome: 'ok', ended: 'quiet', counters: { unknownChats: UPDATES / 2, failures: 0 } })
		expect(line).toMatchObject({ outcome: 'ok', appState: { result: 'owed', triesLeft: 2 }, drain: { maps: 2 * CONTACTS + UPDATES + 2, mapEvents: { 'contacts.upsert': CONTACTS, 'lid-mapping.update': CONTACTS, 'chats.update': UPDATES } } }) // the first mapping's map made the run look, and the look flushed Baileys' buffer
		expect([contacts, mappings, archived]).toEqual([CONTACTS, 2 * CONTACTS, UPDATES / 2])
		expect(report.counters.rowsWritten).toBe(39_461) // 2 rows a mapping for Baileys, 3 a contact (the row and its two unique JIDs), 134 archives, 39 saves of the day's count; production: 44,106
		expect(report.counters.rowsRead).toBe(166_706) // 21 a contact, 14 of them the mapping finding nothing to fill; production: 181,058
		expect(timers).toBe(0)
	}, 60_000)

	it('writes the same rows for the contacts in one map as in one map each: a map costs no row of its own', () =>
		withStore((_store, sql) => {
			const contacts = Array.from({ length: CONTACTS }, (_v, i) => ({ id: `1555${String(3_000_000 + i)}@s.whatsapp.net`, lid: `${80_000_000_000_000 + i}@lid`, name: `Contact ${i}` }))
			const written = (maps: Contact[][]) => {
				const before = sql.counts.written
				for (const map of maps) ingestMap(sql, { 'contacts.upsert': map })
				sql.run('DELETE FROM contacts')
				return sql.counts.written - before - CONTACTS // the delete's own rows
			}
			expect([written([contacts]), written(contacts.map((contact) => [contact]))]).toEqual([3 * CONTACTS, 3 * CONTACTS])
		}), 60_000)
})
