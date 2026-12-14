import { describe, expect, it } from 'vitest'
import { insertMessage } from '../../src/store/messages'
import { aChat, expectIndexMatchesText, text, withStore } from './helpers'

// The checker every store test leans on has to fail when the index and the column disagree.
describe('expectIndexMatchesText', () => {
	it('passes for an index that matches, with accents, repeats and messages without text', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', 1000, 'Café au lait, café noir'))
			insertMessage(sql, text(chat, 'B', 2000, null))
			expect(() => expectIndexMatchesText(sql)).not.toThrow()
		}))

	it('fails when a message is missing from the index', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			const { id } = insertMessage(sql, text(chat, 'A', 1000, 'one two'))
			sql.fts("INSERT INTO messages_fts (messages_fts, rowid, text, chat_id) VALUES ('delete', ?, 'one two', ?)", id, String(chat))
			expect(() => expectIndexMatchesText(sql)).toThrow('to deeply equal')
		}))

	it('fails when the index holds a word the column no longer has', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', 1000, 'one two'))
			sql.run("UPDATE messages SET text = 'one' WHERE wa_id = 'A'")
			expect(() => expectIndexMatchesText(sql)).toThrow('to deeply equal')
		}))

	it('fails when the index holds another chat than the message is in', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', 1000, 'one'))
			sql.run("UPDATE messages SET chat_id = chat_id + 1 WHERE wa_id = 'A'")
			expect(() => expectIndexMatchesText(sql)).toThrow('to deeply equal')
		}))

	it('fails when the column has a word the index lacks', () =>
		withStore((sql) => {
			const chat = aChat(sql)
			insertMessage(sql, text(chat, 'A', 1000, 'one'))
			sql.run("UPDATE messages SET text = 'one two' WHERE wa_id = 'A'")
			expect(() => expectIndexMatchesText(sql)).toThrow('to deeply equal')
		}))
})
