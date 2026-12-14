import { describe, expect, it } from 'vitest'
import { ensureChat, hasIncompleteGroup, updateChat } from '../src/store/chats'
import { GROUP_FETCH_EVERY_MS, GROUP_FETCH_RETRY_MS, GroupFetchStore } from '../src/wa/group-fetch'
import { withStore } from './store/helpers'

const GROUP = '120363000000000001@g.us'
const DETAILS = { subject: 'Trip', description: null, owner: null, addressingMode: null, participants: [] }
const NOW = 1_800_000_000_000

describe('hasIncompleteGroup', () => {
	it('is true for a group with no name or no details, and false for a named one with details and for any other chat', () =>
		withStore((sql) => {
			expect(hasIncompleteGroup(sql)).toBe(false)
			ensureChat(sql, ['15550001111@s.whatsapp.net'], 1) // a person's chat has no group name
			const { row } = ensureChat(sql, [GROUP], 1)
			expect(hasIncompleteGroup(sql)).toBe(true)
			updateChat(sql, row.id, { name: 'Trip' }, 2)
			expect(hasIncompleteGroup(sql)).toBe(true) // a name alone: `chats.get` has no members
			updateChat(sql, row.id, { groupMeta: DETAILS }, 3)
			expect(hasIncompleteGroup(sql)).toBe(false)
		}))
})

describe('GroupFetchStore', () => {
	it('keeps one stamp, and writes one row for each answer and none for a question', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			expect(store.lastAt()).toBeNull()
			const before = sql.counts.written
			expect(store.due(NOW)).toBe('first')
			expect(sql.counts.written).toBe(before)
			store.record(NOW)
			store.record(NOW + 5)
			expect(store.lastAt()).toBe(NOW + 5)
			expect(sql.all('SELECT count(*) AS n FROM group_fetch')).toEqual([{ n: 1 }])
		}))

	it('asks for the first answer, for one a day old, and for an incomplete group once the retry time has passed, and for nothing else', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			store.record(NOW)
			const { row } = ensureChat(sql, [GROUP], 1)
			expect(store.due(NOW + GROUP_FETCH_RETRY_MS - 1)).toBeNull() // an incomplete group, but the last answer is recent
			expect(store.due(NOW + GROUP_FETCH_RETRY_MS)).toBe('unnamed')
			expect(store.due(NOW + GROUP_FETCH_EVERY_MS - 1)).toBe('unnamed')
			expect(store.due(NOW + GROUP_FETCH_EVERY_MS)).toBe('stale')
			updateChat(sql, row.id, { name: 'Trip', groupMeta: DETAILS }, 2)
			expect(store.due(NOW + GROUP_FETCH_RETRY_MS)).toBeNull() // nothing is missing
			expect(store.due(NOW + GROUP_FETCH_EVERY_MS - 1)).toBeNull()
			expect(store.due(NOW + GROUP_FETCH_EVERY_MS)).toBe('stale')
		}))

	it('reads the chats only when the answer is old enough for them to matter', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			store.record(NOW)
			for (let i = 0; i < 50; i++) ensureChat(sql, [`1555000${1000 + i}@s.whatsapp.net`], 1)
			const before = sql.counts.read
			expect(store.due(NOW + 1_000)).toBeNull()
			expect(sql.counts.read - before).toBe(1) // the stamp
			store.due(NOW + GROUP_FETCH_RETRY_MS)
			expect(sql.counts.read - before).toBeGreaterThan(50) // the stamp and a scan of the chats
		}))
})
