import { describe, expect, it } from 'vitest'
import { ensureChat, listChats } from '../../src/store/chats'
import { listContacts, upsertContact } from '../../src/store/contacts'
import { MAX_PAGE_SIZE, pageSize } from '../../src/store/ids'
import { insertMessage, listMessages } from '../../src/store/messages'
import { searchMessages } from '../../src/store/search'
import type { Sql } from '../../src/db/sql'
import type { Page } from '../../src/store/types'
import { aChat, bulkMessages, withStore } from './helpers'

describe('pageSize', () => {
	it('bounds a page size to a whole number from 1 to the store\'s maximum', () => {
		expect([-5, 0, 2.5, 1e9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1, 50, MAX_PAGE_SIZE].map(pageSize)).toEqual([1, 1, 2, MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE, 1, 1, 50, MAX_PAGE_SIZE])
	})
})

// Every list passes its limit through pageSize: SQLite reads every row for LIMIT -5 and refuses LIMIT 2.5 with SQLITE_MISMATCH.
const LISTS: [string, (sql: Sql, limit: number) => Page<unknown>][] = [
	['listMessages', (sql, limit) => listMessages(sql, { chatId: 1 as never, after: null, since: null, limit })],
	['searchMessages', (sql, limit) => searchMessages(sql, { query: 'word', chatId: null, after: null, limit })],
	['listChats', (sql, limit) => listChats(sql, { after: null, limit })],
	['listContacts', (sql, limit) => listContacts(sql, { after: null, limit })],
]

describe.each(LISTS)('%s', (_name, list) => {
	const seeded = <T>(body: (sql: Sql) => T) =>
		withStore((sql) => {
			const chat = aChat(sql)
			expect(chat).toBe(1)
			for (let i = 2; i <= 250; i++) ensureChat(sql, [`${15550000000 + i}@s.whatsapp.net`], 1)
			for (let i = 0; i < 250; i++) upsertContact(sql, { jids: [`${15560000000 + i}@s.whatsapp.net`] }, 1)
			bulkMessages(sql, [chat], 250, (i) => `word ${i}`)
			insertMessage(sql, { chatId: chat, waId: 'X', fromMe: false, ts: 0 as never, kind: 'text', text: 'word', source: 'live' })
			return body(sql)
		})

	it.each([
		[-5, 1],
		[0, 1],
		[2.5, 2],
		[1e9, MAX_PAGE_SIZE],
		[Number.NaN, 1],
	])('reads a page of the bounded size for a limit of %s', (limit, size) =>
		seeded((sql) => {
			const page = list(sql, limit)
			expect(page.items).toHaveLength(size)
			expect(page.nextCursor).not.toBeNull()
		}))
})
