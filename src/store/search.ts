import type { Sql } from '../db/sql'
import { pageSize, searchCursor, toPage } from './ids'
import { BEYOND_ANY_ID, messageColumns, toMessage } from './messages'
import type { MessageSqlRow } from './messages'
import type { ChatId, MessageId, MessageRow, Page } from './types'

/** Words beyond these are ignored. A phrase per word keeps the query a flat AND, and FTS5 refuses an expression nested past 256 levels. */
const MAX_WORDS = 32

/** The words a search looks for: those with a letter or digit, at most `MAX_WORDS`. */
export const queryWords = (text: string): string[] =>
	text.replaceAll('\0', ' ').split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).slice(0, MAX_WORDS) // FTS5 reads a bound string only to its first NUL

/** Each word quoted as a phrase, so no input is FTS5 syntax; null when no word has a letter or digit. The `text` scope keeps "42" from matching a chat id. */
export const matchQuery = (text: string, chatId: ChatId | null): string | null => {
	const words = queryWords(text)
	if (words.length === 0) return null
	const phrases = words.map((word) => `"${word.replaceAll('"', '""')}"`).join(' ')
	return chatId === null ? `text : (${phrases})` : `text : (${phrases}) AND chat_id : "${chatId}"`
}

export interface SearchRequest {
	query: string
	chatId: ChatId | null
	after: MessageId | null
	limit: number
}

/** Messages whose text has every word, newest first: FTS5 walks rowids in order and stops at the limit, where relevance would score every match. */
export const searchMessages = (sql: Sql, { query, chatId, after, limit }: SearchRequest): Page<MessageRow> => {
	const match = matchQuery(query, chatId)
	if (match === null) return { items: [], nextCursor: null }
	const size = pageSize(limit)
	const rows = sql
		.all<MessageSqlRow>(
			`SELECT ${messageColumns('m')} FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH ? AND f.rowid < ? ORDER BY f.rowid DESC LIMIT ?`,
			match,
			after ?? BEYOND_ANY_ID,
			size + 1,
		)
		.map(toMessage)
	return toPage(rows, size, (last) => searchCursor.encode(last.id))
}
