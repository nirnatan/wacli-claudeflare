import { proto } from 'baileys'
import { inList } from '../db/sql'
import type { Sql } from '../db/sql'
import { messageCursor, messageIdBase, pageSize, SECOND_SLOT, sinceCursor, toPage } from './ids'
import type { ChatId, EpochMs, MessageId, MessageKind, MessageRow, MessageSource, MessageStatus, NewMessage, Page } from './types'

const COLUMNS = ['id', 'chat_id AS chatId', 'wa_id AS waId', 'from_me AS fromMe', 'sender_jid AS senderJid', 'ts', 'kind', 'text', 'quoted_wa_id AS quotedWaId', 'media_mime AS mediaMime', 'media_size AS mediaSize', 'media_name AS mediaName', 'status', 'reactions', 'edited_at AS editedAt', 'revoked_at AS revokedAt', 'source']

/** The columns of a `MessageSqlRow`, from the table or the alias given, for a statement that joins another table with a `text` column. */
export const messageColumns = (table = 'messages'): string => COLUMNS.map((column) => `${table}.${column}`).join(', ')

const MESSAGE_COLUMNS = messageColumns()

export interface MessageSqlRow {
	id: number
	chatId: number
	waId: string
	fromMe: number
	senderJid: string | null
	ts: number
	kind: string
	text: string | null
	quotedWaId: string | null
	mediaMime: string | null
	mediaSize: number | null
	mediaName: string | null
	status: number | null
	reactions: string | null
	editedAt: number | null
	revokedAt: number | null
	source: string
	[column: string]: SqlStorageValue
}

const { Status } = proto.WebMessageInfo

/** The stored number as Baileys' own enum member, by its name; null for none, or for a number the enum does not have. */
const statusOf = (value: number | null): MessageStatus | null => (value === null ? null : (Status[Status[value] as keyof typeof Status] ?? null))

export const toMessage = ({ status, ...row }: MessageSqlRow): MessageRow => ({
	...row,
	id: row.id as MessageId,
	chatId: row.chatId as ChatId,
	fromMe: row.fromMe === 1,
	ts: row.ts as EpochMs,
	kind: row.kind as MessageKind, // CHECK constraints hold kind and source to their types
	status: statusOf(status),
	reactions: row.reactions === null ? null : (JSON.parse(row.reactions) as proto.IReaction[]), // only setMessageReactions writes this column
	editedAt: row.editedAt as EpochMs | null,
	revokedAt: row.revokedAt as EpochMs | null,
	source: row.source as MessageSource,
})

export const BEYOND_ANY_ID = Number.MAX_SAFE_INTEGER

/** The next free id in the message's second: one past the highest stored there, or the next second's slot when a second is full. */
const allocateId = (sql: Sql, ts: EpochMs): MessageId => {
	for (let base = messageIdBase(ts); ; base += SECOND_SLOT) {
		const top = sql.all<{ id: number }>('SELECT id FROM messages WHERE id >= ? AND id < ? ORDER BY id DESC LIMIT 1', base, base + SECOND_SLOT)[0]?.id
		if (top === undefined) return base as MessageId
		if (top + 1 < base + SECOND_SLOT) return (top + 1) as MessageId
	}
}

const blob = (bytes: Uint8Array | null | undefined): ArrayBuffer | null => (bytes ? new Uint8Array(bytes).buffer : null) // a copy of just the view's bytes

const index = (sql: Sql, id: MessageId, text: string, chatId: ChatId): void =>
	sql.fts('INSERT INTO messages_fts (rowid, text, chat_id) VALUES (?, ?, ?)', id, text, String(chatId)) // a bound number is a real, which FTS5 would index as the words `1` and `0`

const unindex = (sql: Sql, id: MessageId): void => sql.fts('DELETE FROM messages_fts WHERE rowid = ?', id)

/** Removes the index entries of the rows `where` picks; it reads their ids, so it runs before they are deleted. */
const unindexWhere = (sql: Sql, where: string, ...bindings: SqlStorageValue[]): void =>
	sql.fts(`DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE ${where} AND text IS NOT NULL)`, ...bindings)

/** Stores a message once: a message already stored under the same `(chatId, waId)` writes no rows and gets no second index entry. */
export const insertMessage = (sql: Sql, message: NewMessage): { id: MessageId; inserted: boolean } => {
	const id = allocateId(sql, message.ts)
	const text = message.text ?? null
	const inserted = sql.all<{ id: number }>(
		`INSERT INTO messages (id, chat_id, wa_id, from_me, sender_jid, ts, kind, text, quoted_wa_id, media_mime, media_size, media_name, status, edited_at, source, raw)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (chat_id, wa_id) DO NOTHING RETURNING id`,
		id,
		message.chatId,
		message.waId,
		message.fromMe ? 1 : 0,
		message.senderJid ?? null,
		Number.isFinite(message.ts) ? Math.trunc(message.ts) : 0,
		message.kind,
		text,
		message.quotedWaId ?? null,
		message.mediaMime ?? null,
		message.mediaSize ?? null,
		message.mediaName ?? null,
		message.status ?? null,
		message.editedAt ?? null,
		message.source,
		blob(message.raw),
	).length === 1
	if (!inserted) return { id: (getMessageByKey(sql, message.chatId, message.waId) as MessageRow).id, inserted } // the conflict was with this very key
	if (text !== null) index(sql, id, text, message.chatId)
	return { id, inserted }
}

export const getMessage = (sql: Sql, id: MessageId): MessageRow | null => {
	const row = sql.all<MessageSqlRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`, id)[0]
	return row ? toMessage(row) : null
}

export const getMessageByKey = (sql: Sql, chatId: ChatId, waId: string): MessageRow | null => {
	const row = sql.all<MessageSqlRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND wa_id = ?`, chatId, waId)[0]
	return row ? toMessage(row) : null
}

/** The messages of one chat with these WhatsApp ids, in no order, for the quotes of a page; an id nothing has is left out. */
export const getMessagesByWaIds = (sql: Sql, chatId: ChatId, waIds: readonly string[]): MessageRow[] => {
	const list = inList('wa_id', waIds)
	return sql.all<MessageSqlRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND ${list.sql}`, chatId, ...list.args).map(toMessage)
}

/** The encoded `proto.WebMessageInfo` of a message, which media download and `getMessage` read; no list does. */
export const getMessageRaw = (sql: Sql, id: MessageId): Uint8Array | null => {
	const raw = sql.all<{ raw: ArrayBuffer | null }>('SELECT raw FROM messages WHERE id = ?', id)[0]?.raw
	return raw ? new Uint8Array(raw) : null
}

export interface MessageChange {
	id: MessageId
	changed: boolean
}

/**
 * Replaces a message's text and its index entry. History arrives out of order, so an edit of a revoked message, or one no newer than the
 * edit stored, changes nothing. Null when the message is not stored.
 */
export const editMessage = (sql: Sql, chatId: ChatId, waId: string, edit: { text: string | null; editedAt: EpochMs }): MessageChange | null => {
	const row = sql.all<{ id: number; text: string | null; editedAt: number | null; revokedAt: number | null }>(
		'SELECT id, text, edited_at AS editedAt, revoked_at AS revokedAt FROM messages WHERE chat_id = ? AND wa_id = ?',
		chatId,
		waId,
	)[0]
	if (!row) return null
	const id = row.id as MessageId
	if (row.revokedAt !== null || (row.editedAt !== null && row.editedAt >= edit.editedAt)) return { id, changed: false }
	sql.transaction(() => {
		if (row.text !== edit.text) {
			if (row.text !== null) unindex(sql, id)
			if (edit.text !== null) index(sql, id, edit.text, chatId)
		}
		sql.run('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?', edit.text, edit.editedAt, id)
	})
	return { id, changed: true }
}

/** Marks a message revoked: its text goes, and so does its index entry. A message already revoked keeps its first revoke time. */
export const revokeMessage = (sql: Sql, chatId: ChatId, waId: string, revokedAt: EpochMs): MessageChange | null => {
	const row = sql.all<{ id: number; text: string | null; revokedAt: number | null }>('SELECT id, text, revoked_at AS revokedAt FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	if (row.revokedAt !== null) return { id, changed: false }
	sql.transaction(() => {
		if (row.text !== null) unindex(sql, id)
		sql.run('UPDATE messages SET text = NULL, revoked_at = ? WHERE id = ?', revokedAt, id)
	})
	return { id, changed: true }
}

/** Raises a message's status; a lower or equal one writes nothing. Says whose message it was, because ingest treats the two sides differently. */
export const raiseMessageStatus = (sql: Sql, chatId: ChatId, waId: string, status: MessageStatus): (MessageChange & { fromMe: boolean }) | null => {
	const row = sql.all<{ id: number; fromMe: number; status: number | null }>('SELECT id, from_me AS fromMe, status FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	const stored = statusOf(row.status)
	const changed = stored === null || stored < status
	if (changed) sql.run('UPDATE messages SET status = ? WHERE id = ?', status, id)
	return { id, fromMe: row.fromMe === 1, changed }
}

const reactionsJson = (reactions: readonly proto.IReaction[] | null): string | null =>
	reactions === null ? null : JSON.stringify(reactions.map((r) => proto.Reaction.toObject(proto.Reaction.fromObject(r), { longs: Number }))) // a Long time becomes a number

/** Replaces a message's reactions, the list `updateMessageWithReaction` keeps; the same list again writes nothing. */
export const setMessageReactions = (sql: Sql, chatId: ChatId, waId: string, reactions: readonly proto.IReaction[] | null): MessageChange | null => {
	const row = sql.all<{ id: number; reactions: string | null }>('SELECT id, reactions FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	const next = reactionsJson(reactions)
	if (row.reactions === next) return { id, changed: false }
	sql.run('UPDATE messages SET reactions = ? WHERE id = ?', next, id)
	return { id, changed: true }
}

/** Deletes the stored messages with these WhatsApp ids from one chat, and their index entries. Returns how many were stored. */
export const deleteMessages = (sql: Sql, chatId: ChatId, waIds: readonly string[]): number => {
	const list = inList('wa_id', waIds)
	const where = `chat_id = ? AND ${list.sql}`
	return sql.transaction(() => {
		unindexWhere(sql, where, chatId, ...list.args)
		return sql.all(`DELETE FROM messages WHERE ${where} RETURNING id`, chatId, ...list.args).length
	})
}

const removeChatMessages = (sql: Sql, chatId: ChatId): number => {
	unindexWhere(sql, 'chat_id = ?', chatId)
	return sql.all('DELETE FROM messages WHERE chat_id = ? RETURNING id', chatId).length
}

/** Deletes every message of a chat and their index entries, for `messages.delete` with `all`. The chat row stays. Returns how many were stored. */
export const deleteChatMessages = (sql: Sql, chatId: ChatId): number => sql.transaction(() => removeChatMessages(sql, chatId))

/** Deletes a chat, for `chats.delete`: its row, its messages and their index entries. */
export const deleteChat = (sql: Sql, chatId: ChatId): { chat: boolean; messages: number } =>
	sql.transaction(() => {
		const messages = removeChatMessages(sql, chatId)
		return { chat: sql.run('DELETE FROM chats WHERE id = ?', chatId) > 0, messages }
	})

export interface MessageListRequest {
	chatId: ChatId
	after: MessageId | null
	since: EpochMs | null // only messages stamped at or after this
	limit: number
}

/** A chat's messages, newest first, on `messages_chat`. A `since` bounds the id range from below, so it reads no older row but those of its own second. */
export const listMessages = (sql: Sql, { chatId, after, since, limit }: MessageListRequest): Page<MessageRow> => {
	const size = pageSize(limit)
	const window = since === null ? { where: '', binds: [] } : { where: ' AND id >= ? AND ts >= ?', binds: [messageIdBase(since), since] } // an id holds only the second, and `ts` need not be a whole one
	const rows = sql.all<MessageSqlRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND id < ?${window.where} ORDER BY id DESC LIMIT ?`, chatId, after ?? BEYOND_ANY_ID, ...window.binds, size + 1).map(toMessage)
	return toPage(rows, size, (last) => messageCursor.encode(last.id))
}

/** The most messages one page of `listSince` reads: with `incoming`, the owner's own messages are read and skipped, and nothing indexes `from_me`. */
export const SINCE_SCAN_ROWS = 1_000

export interface SinceRequest {
	fromId: number // the lowest id to read
	sinceMs: EpochMs | null // and of those, only messages stamped at or after this; an id holds only the second
	incoming: boolean // only messages from others
	before: MessageId | null
	limit: number
}

/**
 * Messages of every chat from `fromId` on, newest first, on the primary key. A page reads at most `SINCE_SCAN_ROWS` rows: when it stops there, the
 * cursor is the last id it read, so a short or empty page can still have a next one.
 */
export const listSince = (sql: Sql, { fromId, sinceMs, incoming, before, limit }: SinceRequest): Page<MessageRow> => {
	const size = pageSize(limit)
	const kept: MessageRow[] = []
	let read = 0
	let lowest = 0
	for (const row of sql.each<MessageSqlRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id >= ? AND id < ? ORDER BY id DESC LIMIT ?`, fromId, before ?? BEYOND_ANY_ID, SINCE_SCAN_ROWS)) {
		read++
		lowest = row.id
		if ((incoming && row.fromMe === 1) || (sinceMs !== null && row.ts < sinceMs)) continue
		kept.push(toMessage(row))
		if (kept.length > size) return toPage(kept, size, (last) => sinceCursor.encode(last.id))
	}
	return { items: kept, nextCursor: read === SINCE_SCAN_ROWS ? sinceCursor.encode(lowest as MessageId) : null } // the brand only marks where the number came from
}
