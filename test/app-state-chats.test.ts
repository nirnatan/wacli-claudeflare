import { makeEventBuffer, processSyncAction, proto } from 'baileys'
import type { Chat, ChatMutation, ChatUpdate } from 'baileys'
import { describe, expect, it } from 'vitest'
import type { Sql } from '../src/db/sql'
import { ingest } from '../src/ingest/ingest'
import { addIngest, emptyResult } from '../src/ingest/types'
import type { IngestEvents, IngestResult } from '../src/ingest/types'
import { findChat } from '../src/store/chats'
import { judgeChatState } from '../src/wa/app-state-chats'
import { tapEmitted } from '../src/wa/emitted'
import { ANN, ANN_LID, archive, BOB, chat, deleted, GROUP, markedRead, markedUnread, message, ME, mute, MUTE_UNTIL, OPTIONS, pin, PIN_AT, run, storeMappings, T0, unarchive, upsert } from './fixtures/events'
import { silentLogger } from './silent-logger'
import { withStore } from './store/helpers'

// Every event here comes from Baileys' own `processSyncAction` into Baileys' own buffer, as on a socket; see AGENTS.md, "Testing lessons".

/** A socket's event path as the sync builds it for an account that owes the initial app-state sync: Baileys' buffer, the tap, the judge, and ingest on every map. */
const socket = (sql: Sql, judge = true) => {
	const ev = makeEventBuffer(silentLogger)
	const emitted = tapEmitted(ev)
	let totals: IngestResult = emptyResult()
	const write = (map: IngestEvents) => {
		totals = addIngest(totals, ingest(sql, map, { ...OPTIONS, emitted }))
	}
	const state = judge ? judgeChatState(ev, sql, (updates) => write({ 'chats.update': updates })) : { settle: () => {}, release: () => {} }
	ev.process((map) => {
		write(map)
		state.settle()
	})
	return {
		ev,
		release: state.release,
		get totals() {
			return totals
		},
		initialSync: (...mutations: ChatMutation[]) => {
			for (const m of mutations) processSyncAction(m, ev, { id: ME }, { accountSettings: { unarchiveChats: false } })
		},
		live: (...mutations: ChatMutation[]) => {
			for (const m of mutations) processSyncAction(m, ev, { id: ME })
		},
		history: (...chats: Chat[]) => ev.emit('messaging-history.set', { chats, contacts: [], messages: [], syncType: proto.HistorySync.HistorySyncType.RECENT, isLatest: false }),
	}
}

const stored = (sql: Sql, jid: string) => findChat(sql, [jid])?.row

describe('app state\'s chat updates on an initial sync', () => {
	it('reach a chat stored long before, though Baileys\' buffer holds no chat for them: the service\'s own call', () =>
		withStore((sql) => {
			run(sql, { 'chats.upsert': [chat({ id: ANN }), chat({ id: BOB })] })
			const s = socket(sql)
			s.ev.buffer() // the call is a buffered function, and nothing flushed it before its mutations came
			s.initialSync(archive(ANN), pin(ANN), mute(ANN), markedUnread(BOB))
			s.ev.flush()
			expect(stored(sql, ANN)).toMatchObject({ archived: true, pinnedAt: PIN_AT, mutedUntil: MUTE_UNTIL })
			expect(stored(sql, BOB)).toMatchObject({ unreadCount: 1 })
			expect(s.totals).toMatchObject({ unknownChats: 0, failures: 0 })
		}))

	it('are dropped by Baileys\' own buffer without the judge, which is the defect it repairs', () =>
		withStore((sql) => {
			run(sql, { 'chats.upsert': [chat({ id: ANN })] })
			const s = socket(sql, false)
			s.ev.buffer()
			s.initialSync(archive(ANN), pin(ANN))
			s.ev.flush()
			s.ev.flush()
			expect(stored(sql, ANN)).toMatchObject({ archived: false, pinnedAt: null })
		}))

	it('keep Baileys\' own rule when nothing buffers: a mark as unread older than the chat\'s last message is dropped', () =>
		withStore((sql) => {
			run(sql, upsert(message({ id: 'A1', at: 20, text: 'after the mark' })))
			run(sql, { 'messages.update': [{ key: { remoteJid: ANN, id: 'A1', fromMe: false }, update: { status: proto.WebMessageInfo.Status.READ } }] })
			expect(stored(sql, ANN)?.unreadCount).toBe(0)
			const s = socket(sql)
			s.initialSync(markedUnread(ANN, T0 + 10), archive(ANN)) // a tick flushed the buffer, so these are emitted straight to the listeners
			expect(stored(sql, ANN)).toMatchObject({ unreadCount: 0, archived: true })
			s.initialSync(markedUnread(ANN, T0 + 20))
			expect(stored(sql, ANN)?.unreadCount).toBe(1)
		}))

	it('find a chat stored under the other form of its JID, through a mapping learned after the chat', () =>
		withStore(async (sql) => {
			run(sql, { 'chats.upsert': [chat({ id: ANN })] })
			await storeMappings(sql, { lid: ANN_LID, pn: ANN })
			expect(stored(sql, ANN)?.altJid).toBeNull()
			const s = socket(sql)
			s.ev.buffer()
			s.initialSync(archive(ANN_LID))
			s.ev.flush()
			expect(stored(sql, ANN)?.archived).toBe(true)
		}))

	it('wait for a chat that is not stored yet, and are written with the map that stores it, not at the socket\'s end; one no map brings is counted at the end', () =>
		withStore((sql) => {
			const s = socket(sql)
			s.initialSync(pin(GROUP), archive(ANN))
			expect(stored(sql, GROUP)).toBeUndefined()
			s.history(chat({ id: GROUP, name: 'Group' })) // after a tick's flush: not through the buffer
			expect(stored(sql, GROUP)).toMatchObject({ name: 'Group', pinnedAt: PIN_AT }) // so a cut after this map loses nothing
			expect(s.totals.unknownChats).toBe(0)
			s.release()
			expect(stored(sql, ANN)).toBeUndefined() // never created
			expect(s.totals.unknownChats).toBe(1) // counted
			s.release()
			expect(s.totals.unknownChats).toBe(1) // released once
		}))

	it.each([
		['an archive, then a live unarchive', archive, unarchive, { archived: false }],
		['a mark as unread, then a live mark as read', markedUnread, markedRead, { unreadCount: 0 }],
	])('never overwrite a later live change: %s, the chat stored between them', (_name, first, then, after) =>
		withStore((sql) => {
			const s = socket(sql)
			s.initialSync(first(BOB))
			s.history(chat({ id: BOB }))
			s.live(then(BOB))
			s.release()
			expect(stored(sql, BOB)).toMatchObject(after)
		}))

	it.each([
		['an archive, then a live unarchive', archive, unarchive, { archived: false }],
		['a mark as unread, then a live mark as read', markedUnread, markedRead, { unreadCount: 0 }],
	])('hold a live change behind an older one for its chat, though both reach the map that stores it: %s', (_name, first, then, after) =>
		withStore((sql) => {
			run(sql, { 'chats.upsert': [chat({ id: ANN })] })
			const s = socket(sql)
			s.initialSync(first(BOB))
			s.ev.buffer()
			s.history(chat({ id: BOB }))
			s.live(then(BOB), archive(ANN)) // ANN has nothing held, so its update goes on to Baileys' buffer
			s.ev.flush()
			expect(stored(sql, BOB)).toMatchObject(after)
			expect(stored(sql, ANN)?.archived).toBe(true)
			expect(s.totals.unknownChats).toBe(0)
		}))

	it('wait for the end when only a mapping learned after their chat was stored finds it, and are written then', () =>
		withStore(async (sql) => {
			const s = socket(sql)
			s.initialSync(archive(ANN_LID))
			s.history(chat({ id: ANN })) // the chat comes under the other form, and nothing yet ties the two
			await storeMappings(sql, { lid: ANN_LID, pn: ANN })
			s.history(chat({ id: BOB }))
			expect(stored(sql, ANN)?.archived).toBe(false) // a settle looks only at chats created since its last look
			s.release()
			expect(stored(sql, ANN)?.archived).toBe(true)
			expect(s.totals.unknownChats).toBe(0)
		}))

	it.each([
		['with the map that stores the chat', (s: ReturnType<typeof socket>) => s.history(chat({ id: ANN }))],
		['at the socket\'s end', (s: ReturnType<typeof socket>, sql: Sql) => { run(sql, { 'chats.upsert': [chat({ id: ANN })] }); s.release() }],
	])('keep the order they arrived in when one chat\'s updates come under both forms of its JID, written %s', (_name, bring) =>
		withStore(async (sql) => {
			await storeMappings(sql, { lid: ANN_LID, pn: ANN })
			const s = socket(sql)
			s.initialSync(archive(ANN_LID))
			s.live(unarchive(ANN)) // held behind the archive, under the phone number
			s.live(archive(ANN_LID)) // held under the LID, after the unarchive
			bring(s, sql)
			expect(stored(sql, ANN)?.archived).toBe(true)
		}))

	it('are written with the map that stores their chat under the other form, when the mapping is known', () =>
		withStore(async (sql) => {
			await storeMappings(sql, { lid: ANN_LID, pn: ANN })
			const s = socket(sql)
			s.initialSync(archive(ANN_LID), pin(ANN_LID))
			s.history(chat({ id: ANN }))
			expect(stored(sql, ANN)).toMatchObject({ archived: true, pinnedAt: PIN_AT })
		}))

	it('are judged at the end by Baileys\' rule too', () =>
		withStore((sql) => {
			const s = socket(sql)
			s.initialSync(markedUnread(ANN, T0 + 10))
			run(sql, upsert(message({ id: 'A1', at: 20, text: 'after the mark', status: proto.WebMessageInfo.Status.READ })))
			s.release()
			expect(stored(sql, ANN)?.unreadCount).toBe(0) // read after the mark, so the mark is stale
			expect(s.totals.unknownChats).toBe(0)
		}))

	it('leave what is not a conditional chat update to Baileys, and Baileys still emits no delete for an initial sync', () =>
		withStore((sql) => {
			run(sql, { 'chats.upsert': [chat({ id: ANN }), chat({ id: BOB })] })
			const s = socket(sql)
			s.ev.emit('chats.update', [{ id: ANN, archived: true }])
			s.initialSync(deleted(BOB))
			expect(stored(sql, ANN)?.archived).toBe(true)
			expect(stored(sql, BOB)).toBeDefined()
			s.ev.emit('chats.update', [{ id: ANN, pinned: PIN_AT }, { id: BOB, archived: true, conditional: () => true }]) // a plain update beside a conditional one goes on as it is
			expect(stored(sql, ANN)?.pinnedAt).toBe(PIN_AT)
			expect(stored(sql, BOB)?.archived).toBe(true)
		}))

	it('go on as Baileys hands them when one cannot be judged, and one without an id is counted as a failure', () =>
		withStore((sql) => {
			run(sql, { 'chats.upsert': [chat({ id: ANN })] })
			const s = socket(sql)
			const broken: ChatUpdate['conditional'] = () => {
				throw new Error('a test that breaks')
			}
			s.ev.emit('chats.update', [{ id: ANN, archived: true, conditional: broken }])
			expect(stored(sql, ANN)?.archived).toBe(true)
			s.ev.emit('chats.update', [{ id: BOB, pinned: PIN_AT, conditional: broken }, { archived: true, conditional: () => true }])
			run(sql, { 'chats.upsert': [chat({ id: BOB })] })
			s.release()
			expect(stored(sql, BOB)?.pinnedAt).toBe(PIN_AT)
			expect(s.totals).toMatchObject({ failures: 1, unknownChats: 0 }) // the update with no id
		}))
})

describe('what app state\'s chat updates cost', () => {
	const CHATS = 50
	const jid = (i: number) => `1555000${String(i).padStart(4, '0')}@s.whatsapp.net`
	const seed = (sql: Sql) => run(sql, { 'chats.upsert': Array.from({ length: CHATS }, (_, i) => chat({ id: jid(i) })) })
	const everyChat = () => Array.from({ length: CHATS }, (_, i) => [archive(jid(i)), pin(jid(i)), mute(jid(i))]).flat()

	it.each([
		['buffered, one map', true, { read: 1150, written: 50 }],
		['emitted one by one, a map each', false, { read: 1950, written: 150 }],
	])('for 50 stored chats, each archived, pinned and muted: %s', (_name, buffered, marks) =>
		withStore((sql) => {
			seed(sql)
			const s = socket(sql)
			const before = sql.counts
			if (buffered) s.ev.buffer()
			s.initialSync(...everyChat())
			s.ev.flush()
			const after = sql.counts
			expect({ read: after.read - before.read, written: after.written - before.written }).toEqual(marks)
			s.initialSync(...everyChat())
			s.ev.flush()
			expect(sql.counts.written).toBe(after.written) // a state already stored writes nothing
		}))

	it('while 50 updates wait for chats no map brings: what every map reads more, whatever is held', () =>
		withStore((sql) => {
			const s = socket(sql)
			const read = (emit: () => void) => {
				const before = sql.counts.read
				emit()
				return sql.counts.read - before
			}
			const plain = read(() => s.history(chat({ id: ANN })))
			const again = read(() => s.history(chat({ id: ANN })))
			s.initialSync(...Array.from({ length: CHATS }, (_, i) => archive(jid(i))))
			expect(read(() => s.history(chat({ id: BOB }))) - plain).toBe(2) // the chats created since the last look, one here, and the newest id; judging every held update read 4 rows each, on every map
			expect(read(() => s.history(chat({ id: ANN }))) - again).toBe(2) // no chat created: the same two statements, and no held update judged
		}))

	it('emit no empty update for what they hold, which would reach every listener as a map of its own', () =>
		withStore((sql) => {
			const s = socket(sql)
			let maps = 0
			s.ev.process(() => {
				maps++
			})
			s.initialSync(...Array.from({ length: CHATS }, (_, i) => archive(jid(i))))
			expect(maps).toBe(0)
		}))
})
