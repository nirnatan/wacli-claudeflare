// Port of wacli's internal/store/search.go. The Durable Object store always has FTS5, so only searchFTS is ported.
import type { StoreDb } from './db'
import type { MessagePageKey } from './messages'
import { appendStringFilter, messageSelectColumns, type Query, scanMessages } from './messages-query'
import { type Message, type Params, type SearchMessagesParams, ZERO_SEARCH_MESSAGES_PARAMS } from './types'
import { fields, goQuote, goToLower, trimSpace, unixOf, withZero } from './util'

export function searchMessages(db: StoreDb, params: Params<SearchMessagesParams, 'query'>): Message[] {
	const p = withZero(ZERO_SEARCH_MESSAGES_PARAMS, params)
	if (trimSpace(p.query) === '') throw new Error('query is required')
	const msgType = normalizedMessageType(p.type)
	if (msgType !== '' && !VALID_SEARCH_TYPES.has(msgType)) throw new Error(`unsupported message type ${goQuote(p.type)}`)
	if (p.hasMedia && msgType === 'text') throw new Error('cannot combine has-media with type=text')
	if (p.limit <= 0) p.limit = 50
	return scanMessages(db, buildSearchFtsQuery(p, null, 'ftsFirst')).map((s) => s.message)
}

/**
 * Go's sanitizeFTSQuery: quote every whitespace-separated token, so FTS5 syntax in user input stays literal
 * and several words still match as an implicit AND.
 */
export function sanitizeFTSQuery(q: string): string {
	const tokens = fields(q)
	if (tokens.length === 0) return '""'
	return tokens.map((tok) => `"${tok.replaceAll('"', '""')}"`).join(' ')
}

/**
 * Which plan the FTS query asks for. 'original' is wacli's text, where a chat or time filter lets SQLite walk
 * idx_messages_chat_ts first. 'ftsFirst' writes those filter columns with a unary plus so the FTS index drives
 * the scan; the results are the same.
 */
export type SearchFtsVariant = 'original' | 'ftsFirst'

/** The SQL and arguments of Go's searchFTS for validated params with a positive limit. */
export function buildSearchFtsQuery(p: SearchMessagesParams, key: MessagePageKey | null, variant: SearchFtsVariant): Query {
	const col = (name: string): string => (variant === 'ftsFirst' ? `+${name}` : name)
	const q: Query = {
		sql: `
		SELECT ${messageSelectColumns("snippet(messages_fts, 0, '[', ']', '…', 12)")},bm25(messages_fts) AS rank
		FROM messages_fts
		JOIN messages m ON messages_fts.rowid = m.rowid
		LEFT JOIN chats c ON c.jid = m.chat_jid
		LEFT JOIN starred s ON s.chat_jid = m.chat_jid AND s.msg_id = m.msg_id
		WHERE messages_fts MATCH ? AND m.deleted_at IS NULL`,
		args: [sanitizeFTSQuery(p.query)],
	}
	appendStringFilter(q, col('m.chat_jid'), p.chatJID, p.chatJIDs ?? [])
	if (trimSpace(p.from) !== '') {
		q.sql += ' AND m.sender_jid = ?'
		q.args.push(p.from)
	}
	if (p.after !== null) {
		q.sql += ` AND ${col('m.ts')} > ?`
		q.args.push(unixOf(p.after))
	}
	if (p.before !== null) {
		q.sql += ` AND ${col('m.ts')} < ?`
		q.args.push(unixOf(p.before))
	}
	if (p.hasMedia) q.sql += " AND COALESCE(m.media_type,'') != ''"
	if (p.forwarded) q.sql += ' AND m.is_forwarded = 1'
	if (p.starred) q.sql += ' AND s.msg_id IS NOT NULL'
	const msgType = normalizedMessageType(p.type)
	if (msgType === 'text') {
		q.sql += " AND COALESCE(m.media_type,'') = ''"
	} else if (msgType !== '') {
		q.sql += " AND LOWER(COALESCE(m.media_type,'')) = ?"
		q.args.push(msgType)
	}
	if (key !== null) {
		q.sql += ' AND (bm25(messages_fts)>? OR (bm25(messages_fts)=? AND m.rowid<?))'
		q.args.push(key.score, key.score, key.row)
	}
	q.sql += ' ORDER BY bm25(messages_fts), m.rowid DESC LIMIT ?'
	q.args.push(p.limit)
	return q
}

const normalizedMessageType = (s: string): string => goToLower(trimSpace(s))

const VALID_SEARCH_TYPES = new Set(['text', 'image', 'video', 'audio', 'document'])

/** Go's HasFTS. The Durable Object's SQLite always has FTS5. */
export const hasFTS = (_db: StoreDb): boolean => true
