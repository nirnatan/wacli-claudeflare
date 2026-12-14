import { describe, expect, it } from 'vitest'
import { searchCursor } from '../../src/store/ids'
import { editMessage, insertMessage } from '../../src/store/messages'
import { matchQuery, searchMessages } from '../../src/store/search'
import type { ChatId, MessageId } from '../../src/store/types'
import { aChat, bulkMessages, expectIndexMatchesText, ms, text, withStore } from './helpers'

type Db = Parameters<Parameters<typeof withStore>[0]>[0]

const find = (sql: Db, query: string, chatId: ChatId | null = null, limit = 50) => searchMessages(sql, { query, chatId, after: null, limit }).items.map((m) => m.text)

const seedWords = (sql: Db) => {
	const chat = aChat(sql)
	const texts = ['apple pie', 'banana bread', 'apple banana smoothie', 'a near miss', 'Café crème', 'or and not', 'the apple or the banana', 'foo-bar baz']
	for (const [i, body] of texts.entries()) insertMessage(sql, text(chat, `S${i}`, 1_765_584_000_000 + i * 1000, body))
	return chat
}

describe('matchQuery', () => {
	it('quotes each word as a phrase, doubles the quotes inside it, and searches the text column only', () => {
		expect(matchQuery('hello world', null)).toBe('text : ("hello" "world")')
		expect(matchQuery('  say   "hi"  ', null)).toBe('text : ("say" """hi""")')
		expect(matchQuery('a\tb\nc', null)).toBe('text : ("a" "b" "c")')
		expect(matchQuery('a\0b c\0', null)).toBe('text : ("a" "b" "c")')
	})

	it('adds the chat as a word of its own column', () => {
		expect(matchQuery('hello', 42 as ChatId)).toBe('text : ("hello") AND chat_id : "42"')
	})

	it('drops a word with no letter or digit, and has no query when nothing is left', () => {
		expect(matchQuery('hello - * "', null)).toBe('text : ("hello")')
		for (const nothing of ['', '   ', '"', '*', '-', '()', '🎉', '"" ""']) expect(matchQuery(nothing, 7 as ChatId)).toBeNull()
		expect(matchQuery('日本語 ١٢٣', null)).toBe('text : ("日本語" "١٢٣")')
	})

	it('reads only the first 32 words', () => {
		const words = Array.from({ length: 40 }, (_, i) => `w${i}`)
		expect(matchQuery(words.join(' '), null)?.match(/"w\d+"/g)).toHaveLength(32)
	})
})

describe('searchMessages', () => {
	it('requires every word, in any order, and matches whole words only', () =>
		withStore((sql) => {
			seedWords(sql)
			expect(find(sql, 'apple banana')).toEqual(['the apple or the banana', 'apple banana smoothie'])
			expect(find(sql, 'banana apple')).toEqual(['the apple or the banana', 'apple banana smoothie'])
			expect(find(sql, 'appl')).toEqual([])
			expect(find(sql, 'APPLE')).toEqual(['the apple or the banana', 'apple banana smoothie', 'apple pie'])
		}))

	it('ignores case and accents, as the index does', () =>
		withStore((sql) => {
			seedWords(sql)
			expect(find(sql, 'cafe creme')).toEqual(['Café crème'])
			expect(find(sql, 'CAFÉ')).toEqual(['Café crème'])
		}))

	it('returns the newest message first', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			for (const [i, ts] of [3000, 1000, 2000].entries()) insertMessage(sql, text(chat, `N${i}`, 1_765_584_000_000 + ts, `needle ${ts}`))
			expect(find(sql, 'needle')).toEqual(['needle 3000', 'needle 2000', 'needle 1000'])
		}))

	// Input is a query, never FTS5 syntax: each of these once raised a syntax error or changed what was asked.
	it.each(['"', '""', '"apple', 'apple"', '*', 'app*', '-', '-apple', 'apple -banana', 'NEAR(', 'NEAR(apple banana)', '(apple', 'apple)', 'apple OR banana', 'apple AND banana', 'NOT apple', 'text:apple', '{text}: apple', '^apple', 'apple + banana', "'; DROP TABLE messages; --", '\\', '%', '_', '\u0000apple', 'apple\u0000'])('takes %j as words, neither failing nor reading it as syntax', (query) =>
		withStore((sql) => {
			seedWords(sql)
			expect(() => find(sql, query)).not.toThrow()
			expect(sql.all('SELECT id FROM messages')).toHaveLength(8)
		}))

	it('does not let an operator word change which messages match', () =>
		withStore((sql) => {
			seedWords(sql)
			expect(find(sql, 'apple OR banana')).toEqual(['the apple or the banana']) // the three words, all required
			expect(find(sql, 'or and not')).toEqual(['or and not'])
			expect(find(sql, 'NOT apple')).toEqual([]) // no message has "not" and "apple"
			expect(find(sql, 'apple -banana')).toEqual(['the apple or the banana', 'apple banana smoothie'])
			expect(find(sql, 'app*')).toEqual([])
			expect(find(sql, 'NEAR(')).toEqual(['a near miss'])
			expect(find(sql, 'text:apple')).toEqual([])
			expect(find(sql, 'foo-bar')).toEqual(['foo-bar baz']) // the two words, adjacent
			expect(find(sql, 'bar foo')).toEqual(['foo-bar baz'])
		}))

	it('finds nothing for a query that has no word', () =>
		withStore((sql) => {
			seedWords(sql)
			for (const nothing of ['', ' ', '"', '*', '-', '🎉']) {
				expect(searchMessages(sql, { query: nothing, chatId: null, after: null, limit: 10 })).toEqual({ items: [], nextCursor: null })
			}
		}))

	it('filters to one chat', () =>
		withStore((sql) => {
			const a = aChat(sql)
			const b = aChat(sql, '15550002222@s.whatsapp.net')
			insertMessage(sql, text(a, '1', 1000, 'shared word in a'))
			insertMessage(sql, text(b, '1', 2000, 'shared word in b'))
			insertMessage(sql, text(b, '2', 3000, 'only b'))
			expect(find(sql, 'shared', a)).toEqual(['shared word in a'])
			expect(find(sql, 'shared', b)).toEqual(['shared word in b'])
			expect(find(sql, 'shared')).toEqual(['shared word in b', 'shared word in a'])
			expect(find(sql, 'only', a)).toEqual([])
		}))

	it('does not find text that was edited away, revoked or deleted', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', 1000, 'alpha beta'))
			editMessage(sql, chat, 'A', { text: 'gamma', editedAt: ms(5) })
			expect(find(sql, 'alpha')).toEqual([])
			expect(find(sql, 'gamma')).toEqual(['gamma'])
			expectIndexMatchesText(sql)
		}))

	it('returns every match once across pages, with more matches than a page', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			bulkMessages(sql, [chat], 120, (i) => `common word ${i}`)
			const ids: number[] = []
			let after: MessageId | null = null
			let pages = 0
			do {
				const page = searchMessages(sql, { query: 'common', chatId: null, after, limit: 50 })
				ids.push(...page.items.map((m) => m.id))
				after = page.nextCursor === null ? null : searchCursor.decode(page.nextCursor)
				pages++
			} while (after !== null)
			expect(pages).toBe(3)
			expect(ids).toHaveLength(120)
			expect(new Set(ids).size).toBe(120)
			expect(ids).toEqual([...ids].sort((a, b) => b - a))
		}))

	it('ends without an empty last page when the matches fit a page exactly', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			bulkMessages(sql, [chat], 50, () => 'exact fit')
			expect(searchMessages(sql, { query: 'exact', chatId: null, after: null, limit: 50 }).nextCursor).toBeNull()
			expect(searchMessages(sql, { query: 'exact', chatId: null, after: null, limit: 49 }).nextCursor).not.toBeNull()
		}))

	it('pages through one chat\'s matches alone, every one once, though other chats have far more of the word', () =>
		withStore((sql) => {
			const chats = Array.from({ length: 40 }, (_, i) => aChat(sql, `${15550000000 + i}@s.whatsapp.net`))
			const count = 2_500
			bulkMessages(sql, chats, count, (i) => `windowed ${i}`)
			const first = chats[0] as ChatId
			const seen: number[] = []
			let after: MessageId | null = null
			let calls = 0
			do {
				const page = searchMessages(sql, { query: 'windowed', chatId: first, after, limit: 50 })
				expect(page.items.every((m) => m.chatId === first)).toBe(true)
				seen.push(...page.items.map((m) => m.id))
				after = page.nextCursor === null ? null : searchCursor.decode(page.nextCursor)
				calls++
			} while (after !== null)
			expect(seen).toHaveLength(Math.ceil(count / 40))
			expect(new Set(seen).size).toBe(seen.length)
			expect(calls).toBe(2) // 63 matches in 50 + 13: no short pages and no empty one
		}))

	it('does not match a message by the id of its chat', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', 1000, 'nothing numeric here'))
			expect(find(sql, String(chat))).toEqual([])
			expect(find(sql, `chat_id:${chat}`)).toEqual([])
			expect(find(sql, 'numeric', chat)).toEqual(['nothing numeric here'])
			expect(find(sql, 'numeric', (chat + 1) as ChatId)).toEqual([])
		}))

	it('resumes after a cursor', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			bulkMessages(sql, [chat], 10, (i) => `resume ${i}`)
			const all = searchMessages(sql, { query: 'resume', chatId: null, after: null, limit: 10 }).items
			const cut = all[3]?.id as MessageId
			expect(searchMessages(sql, { query: 'resume', chatId: null, after: cut, limit: 10 }).items.map((m) => m.id)).toEqual(all.slice(4).map((m) => m.id))
		}))
})
