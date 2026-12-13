// Port of wacli's internal/store/starred.go.
import type { StoreDb } from './db'
import { appendStringFilter, messageSelectColumns, type Query, scanMessages } from './messages-query'
import { SET_STARRED_DELETE, SET_STARRED_UPSERT } from './messages-sql'
import {
	type ListStarredMessagesParams,
	type Message,
	type Params,
	type SetStarredParams,
	ZERO_LIST_STARRED_MESSAGES_PARAMS,
	ZERO_SET_STARRED_PARAMS,
} from './types'
import { boolToInt, nullString, trimSpace, unixOf, withZero } from './util'

export function setStarred(db: StoreDb, params: Params<SetStarredParams, 'chatJID' | 'msgID'>): void {
	const p = withZero(ZERO_SET_STARRED_PARAMS, params)
	const chatJID = trimSpace(p.chatJID)
	const msgID = trimSpace(p.msgID)
	if (chatJID === '') throw new Error('chat JID is required')
	if (msgID === '') throw new Error('message ID is required')
	if (!p.starred) {
		db.run(SET_STARRED_DELETE, chatJID, msgID)
		return
	}
	const starredAt = p.starredAt ?? db.now()
	db.run(SET_STARRED_UPSERT, chatJID, msgID, nullString(p.senderJID), boolToInt(p.fromMe), unixOf(starredAt))
}

export function listStarredMessages(db: StoreDb, params: Params<ListStarredMessagesParams>): Message[] {
	const p = withZero(ZERO_LIST_STARRED_MESSAGES_PARAMS, params)
	const limit = p.limit <= 0 ? 50 : p.limit
	const q: Query = {
		sql: `
		SELECT ${messageSelectColumns('')}
		FROM messages m
		LEFT JOIN chats c ON c.jid = m.chat_jid
		JOIN starred s ON s.chat_jid = m.chat_jid AND s.msg_id = m.msg_id
		WHERE m.deleted_at IS NULL`,
		args: [],
	}
	appendStringFilter(q, 'm.chat_jid', p.chatJID, p.chatJIDs ?? [])
	if (p.after !== null) {
		q.sql += ' AND s.starred_at > ?'
		q.args.push(unixOf(p.after))
	}
	if (p.before !== null) {
		q.sql += ' AND s.starred_at < ?'
		q.args.push(unixOf(p.before))
	}
	q.sql += p.asc ? ' ORDER BY s.starred_at ASC, m.rowid ASC LIMIT ?' : ' ORDER BY s.starred_at DESC, m.rowid DESC LIMIT ?'
	q.args.push(limit)
	return scanMessages(db, q).map((s) => s.message)
}
