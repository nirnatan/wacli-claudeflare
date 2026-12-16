import { makeEventBuffer, processSyncAction, proto } from 'baileys'
import type { ChatMutation, ChatUpdate } from 'baileys'
import { describe, expect, it } from 'vitest'
import type { Sql } from '../src/db/sql'
import { ingest } from '../src/ingest/ingest'
import { addIngest, emptyResult } from '../src/ingest/types'
import type { IngestResult } from '../src/ingest/types'
import { findChat } from '../src/store/chats'
import { judgeChatState } from '../src/wa/app-state-chats'
import { tapEmitted } from '../src/wa/emitted'
import { ANN, ANN_LID, archive, BOB, chat, deleted, GROUP, markedUnread, message, ME, mute, MUTE_UNTIL, OPTIONS, pin, PIN_AT, run, storeMappings, T0, upsert } from './fixtures/events'
import { silentLogger } from './silent-logger'
import { withStore } from './store/helpers'

// Every event here comes from Baileys' own `processSyncAction` into Baileys' own buffer, as on a socket; see AGENTS.md, "Testing lessons".

/** A socket's event path as the sync builds it for an account that owes the initial app-state sync: Baileys' buffer, the tap, the judge, and ingest on every map. */
const socket = (sql: Sql, judge = true) => {
	const ev = makeEventBuffer(silentLogger)
	const emitted = tapEmitted(ev)
	const state = judge ? judgeChatState(ev, sql) : { release: () => {} }
	let totals: IngestResult = emptyResult()
	ev.process((map) => {
		totals = addIngest(totals, ingest(sql, map, { ...OPTIONS, emitted }))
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

	it('wait for a chat that is not stored yet, and reach it at the socket\'s end once a later history chunk brought it', () =>
		withStore((sql) => {
			const s = socket(sql)
			s.initialSync(pin(GROUP), archive(ANN))
			expect(stored(sql, GROUP)).toBeUndefined()
			s.ev.emit('messaging-history.set', { chats: [chat({ id: GROUP, name: 'Group' })], contacts: [], messages: [], syncType: proto.HistorySync.HistorySyncType.RECENT, isLatest: false }) // after a tick's flush: not through the buffer
			expect(stored(sql, GROUP)).toMatchObject({ pinnedAt: null })
			s.release()
			expect(stored(sql, GROUP)).toMatchObject({ name: 'Group', pinnedAt: PIN_AT })
			expect(stored(sql, ANN)).toBeUndefined() // never created
			expect(s.totals.unknownChats).toBe(1) // counted
			s.release()
			expect(s.totals.unknownChats).toBe(1) // released once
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
})
