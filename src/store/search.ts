import type { Sql } from '../db/sql'
import { searchCursor } from './ids'
import { BEYOND_ANY_ID, messageColumns, toMessage } from './messages'
import type { MessageSqlRow } from './messages'
import type { ChatId, MessageId, MessageRow, Page } from './types'

/** Words beyond these are ignored. A phrase per word keeps the query a flat AND, and FTS5 refuses an expression nested past 256 levels. */
const MAX_WORDS = 32

/**
 * The FTS5 query for what a person typed, searched in the `text` column only: each whitespace-separated word as one quoted phrase, with its
 * quotes doubled, and all of them required. Inside quotes FTS5 has no syntax left (no `OR`, `NEAR`, `*`, `-`, column filter), so no input can
 * form an operator or raise a syntax error. A NUL ends a bound string for FTS5's parser, so it counts as a space. A word with no letter or
 * digit has no token to match and is dropped. Null when nothing is left to search for. The chat is a word in the `chat_id` column, which the
 * `text` scope keeps a search for "42" from matching.
 */
export const matchQuery = (text: string, chatId: ChatId | null): string | null => {
	const words = text.replaceAll('\0', ' ').split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word)).slice(0, MAX_WORDS)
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

/**
 * Messages whose text has every word, newest first (not by relevance, which would score every match before a limit applied). FTS5 walks its
 * index in rowid order and stops at the limit, so a page reads about `limit` + 1 rows whatever the word's frequency, and a chat filter reads
 * only that chat's matches.
 */
export const searchMessages = (sql: Sql, { query, chatId, after, limit }: SearchRequest): Page<MessageRow> => {
	const match = matchQuery(query, chatId)
	if (match === null) return { items: [], nextCursor: null }
	const rows = sql
		.all<MessageSqlRow>(
			`SELECT ${messageColumns('m')} FROM messages_fts f JOIN messages m ON m.id = f.rowid WHERE messages_fts MATCH ? AND f.rowid < ? ORDER BY f.rowid DESC LIMIT ?`,
			match,
			after ?? BEYOND_ANY_ID,
			limit + 1,
		)
		.map(toMessage)
	const items = rows.slice(0, limit)
	const last = items.at(-1)
	return { items, nextCursor: rows.length > limit && last ? searchCursor.encode(last.id) : null }
}
