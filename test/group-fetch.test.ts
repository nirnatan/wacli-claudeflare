import { describe, expect, it } from 'vitest'
import { ensureChat, hasIncompleteGroup, updateChat } from '../src/store/chats'
import { GROUP_QUERY, GroupFetchStore } from '../src/wa/group-fetch'
import { withStore } from './store/helpers'

const GROUP = '120363000000000001@g.us'
const DETAILS = { subject: 'Trip', description: null, owner: null, addressingMode: null, participants: [] }
const NOW = 1_800_000_000_000
const { everyMs, retryMs } = GROUP_QUERY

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
	it('writes 2 rows to create its table and none when it exists', () =>
		withStore((sql) => {
			sql.run('DROP TABLE IF EXISTS group_query')
			const before = sql.counts.written
			const stores = [new GroupFetchStore(sql)]
			expect(sql.counts.written - before).toBe(2)
			stores.push(new GroupFetchStore(sql))
			expect(sql.counts.written - before).toBe(2)
		}))

	it('asks first, then a day after any answer that left every group complete, and reads one row to decide', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			expect(store.due(NOW)).toBe('first')
			store.record(NOW, { why: 'first', result: 'ok' })
			const before = sql.counts.read
			expect(store.due(NOW + retryMs)).toBeNull()
			expect(store.due(NOW + everyMs - 1)).toBeNull()
			expect(sql.counts.read - before).toBe(2) // the row, twice: no scan of the chats
			expect(store.due(NOW + everyMs)).toBe('stale')
		}))

	it.each(['failed', 'timeout', 'cut'] as const)('waits six hours after an attempt that was %s, whatever the groups', (result) =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			store.record(NOW, { why: 'stale', result })
			expect(store.due(NOW + retryMs - 1)).toBeNull()
			expect(store.due(NOW + retryMs)).toBe('unanswered')
			expect(store.due(NOW + everyMs)).toBe('stale')
		}))

	it('asks once more six hours after an answer that left a group incomplete, and after that answer only daily, so a group the account has left costs one extra ask a day', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			ensureChat(sql, [GROUP], 1) // a group the account has left: no answer names it
			store.record(NOW, { why: 'stale', result: 'ok' })
			expect(store.due(NOW + retryMs - 1)).toBeNull()
			expect(store.due(NOW + retryMs)).toBe('incomplete')
			store.record(NOW + retryMs, { why: 'incomplete', result: 'ok' })
			expect(store.due(NOW + 2 * retryMs)).toBeNull()
			expect(store.due(NOW + retryMs + everyMs - 1)).toBeNull()
			expect(store.due(NOW + retryMs + everyMs)).toBe('stale')
		}))

	it('asks again six hours after the extra ask when that one got no answer', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			ensureChat(sql, [GROUP], 1)
			store.record(NOW, { why: 'incomplete', result: 'timeout' })
			expect(store.due(NOW + retryMs)).toBe('unanswered')
		}))

	it('keeps one row, and writes one row for each attempt', () =>
		withStore((sql) => {
			const store = new GroupFetchStore(sql)
			for (const at of [NOW, NOW + 1, NOW + 2]) {
				const before = sql.counts.written
				store.record(at, { why: 'stale', result: 'ok' })
				expect(sql.counts.written - before).toBe(1)
			}
			expect(store.last()).toEqual({ askedAt: NOW + 2, retry: null })
			expect(sql.all('SELECT count(*) AS n FROM group_query')).toEqual([{ n: 1 }])
		}))
})
