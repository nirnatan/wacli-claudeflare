import { inList } from '../db/sql'
import type { Sql } from '../db/sql'
import { messageCursor, messageIdBase, SECOND_SLOT } from './ids'
import type { ChatId, Json, MessageId, MessageKind, MessageRow, MessageSource, NewMessage, Page } from './types'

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

export const toMessage = (row: MessageSqlRow): MessageRow => ({
	...row,
	id: row.id as MessageId,
	chatId: row.chatId as ChatId,
	fromMe: row.fromMe === 1,
	kind: row.kind as MessageKind, // CHECK constraints hold kind and source to their types
	source: row.source as MessageSource,
	reactions: row.reactions === null ? null : (JSON.parse(row.reactions) as Json), // only setMessageReactions writes this column
})

export /** The chat's word in the FTS5 index. A bound JavaScript number is a real, and FTS5 would index `1.0` as the two words `1` and `0`; the 'delete' that follows reads the integer column and would not match them. */
const indexedChat = (chatId: ChatId): string => String(chatId)

export const BEYOND_ANY_ID = Number.MAX_SAFE_INTEGER

/**
 * The next free id in the message's second: one ranged read of the primary key finds the highest id used there. When a second is full
 * (a million messages) the message takes the next second's slot.
 */
const allocateId = (sql: Sql, tsMs: number): MessageId => {
	for (let base = messageIdBase(tsMs); ; base += SECOND_SLOT) {
		const top = sql.all<{ id: number }>('SELECT id FROM messages WHERE id >= ? AND id < ? ORDER BY id DESC LIMIT 1', base, base + SECOND_SLOT)[0]?.id
		if (top === undefined) return base as MessageId
		if (top + 1 < base + SECOND_SLOT) return (top + 1) as MessageId
	}
}

const blob = (bytes: Uint8Array | null | undefined): ArrayBuffer | null => (bytes ? new Uint8Array(bytes).buffer : null) // a copy of just the view's bytes

/**
 * Stores a message once. A message already stored under the same `(chatId, waId)` writes no rows, and gets no second FTS5 entry. The
 * id is the message's time, so id order is time order whatever order messages arrive in. Only a message with text is indexed.
 */
export const insertMessage = (sql: Sql, message: NewMessage): { id: MessageId; inserted: boolean } => {
	const id = allocateId(sql, message.ts)
	const text = message.text ?? null
	const inserted = sql.all<{ id: number }>(
		`INSERT INTO messages (id, chat_id, wa_id, from_me, sender_jid, ts, kind, text, quoted_wa_id, media_mime, media_size, media_name, status, source, raw)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (chat_id, wa_id) DO NOTHING RETURNING id`,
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
		message.source,
		blob(message.raw),
	).length === 1
	if (!inserted) return { id: (getMessageByKey(sql, message.chatId, message.waId) as MessageRow).id, inserted } // the conflict was with this very key
	if (text !== null) sql.fts('INSERT INTO messages_fts (rowid, text, chat_id) VALUES (?, ?, ?)', id, text, indexedChat(message.chatId))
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

/** The encoded `proto.WebMessageInfo` of a message, which media download and `getMessage` read; no list does. */
export const getMessageRaw = (sql: Sql, id: MessageId): Uint8Array | null => {
	const raw = sql.all<{ raw: ArrayBuffer | null }>('SELECT raw FROM messages WHERE id = ?', id)[0]?.raw
	return raw ? new Uint8Array(raw) : null
}

export interface MessageChange {
	id: MessageId
	changed: boolean
}

/** Removes the FTS5 entries of the rows `where` picks by the values the index holds, which are the columns' own; call it before the rows change. */
const unindex = (sql: Sql, where: string, ...bindings: SqlStorageValue[]): void =>
	sql.fts(`INSERT INTO messages_fts (messages_fts, rowid, text, chat_id) SELECT 'delete', id, text, chat_id FROM messages WHERE ${where} AND text IS NOT NULL`, ...bindings)

/** Replaces a message's text and moves its FTS5 entry. Null when the message is not stored. */
export const editMessage = (sql: Sql, chatId: ChatId, waId: string, edit: { text: string | null; editedAt: number }): MessageChange | null => {
	const row = sql.all<{ id: number; text: string | null; editedAt: number | null }>('SELECT id, text, edited_at AS editedAt FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	if (row.text === edit.text && row.editedAt === edit.editedAt) return { id, changed: false }
	sql.transaction(() => {
		if (row.text !== edit.text) {
			unindex(sql, 'id = ?', id)
			if (edit.text !== null) sql.fts('INSERT INTO messages_fts (rowid, text, chat_id) VALUES (?, ?, ?)', id, edit.text, indexedChat(chatId))
		}
		sql.run('UPDATE messages SET text = ?, edited_at = ? WHERE id = ?', edit.text, edit.editedAt, id)
	})
	return { id, changed: true }
}

/** Marks a message revoked: its text goes, and so does its FTS5 entry. A message already revoked keeps its first revoke time. */
export const revokeMessage = (sql: Sql, chatId: ChatId, waId: string, revokedAt: number): MessageChange | null => {
	const row = sql.all<{ id: number; revokedAt: number | null }>('SELECT id, revoked_at AS revokedAt FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	if (row.revokedAt !== null) return { id, changed: false }
	sql.transaction(() => {
		unindex(sql, 'id = ?', id)
		sql.run('UPDATE messages SET text = NULL, revoked_at = ? WHERE id = ?', revokedAt, id)
	})
	return { id, changed: true }
}

/** Raises a message's status; a lower or equal one writes nothing. Says whose message it was, because ingest treats the two sides differently. */
export const raiseMessageStatus = (sql: Sql, chatId: ChatId, waId: string, status: number): (MessageChange & { fromMe: boolean }) | null => {
	const row = sql.all<{ id: number; fromMe: number; status: number | null }>('SELECT id, from_me AS fromMe, status FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	const changed = row.status === null || row.status < status
	if (changed) sql.run('UPDATE messages SET status = ? WHERE id = ?', status, id)
	return { id, fromMe: row.fromMe === 1, changed }
}

/** Replaces a message's reactions; the same list again writes nothing. */
export const setMessageReactions = (sql: Sql, chatId: ChatId, waId: string, reactions: Json | null): MessageChange | null => {
	const row = sql.all<{ id: number; reactions: string | null }>('SELECT id, reactions FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId)[0]
	if (!row) return null
	const id = row.id as MessageId
	const next = reactions === null ? null : JSON.stringify(reactions)
	if (row.reactions === next) return { id, changed: false }
	sql.run('UPDATE messages SET reactions = ? WHERE id = ?', next, id)
	return { id, changed: true }
}

/** Deletes the stored messages with these WhatsApp ids from one chat, and their FTS5 entries. Returns how many were stored. */
export const deleteMessages = (sql: Sql, chatId: ChatId, waIds: readonly string[]): number => {
	const list = inList('wa_id', waIds)
	const where = `chat_id = ? AND ${list.sql}`
	return sql.transaction(() => {
		unindex(sql, where, chatId, ...list.args)
		return sql.all(`DELETE FROM messages WHERE ${where} RETURNING id`, chatId, ...list.args).length
	})
}

/** Deletes every message of a chat and their FTS5 entries. The chat row stays. Returns how many were stored. */
export const deleteChatMessages = (sql: Sql, chatId: ChatId): number =>
	sql.transaction(() => {
		unindex(sql, 'chat_id = ?', chatId)
		return sql.all('DELETE FROM messages WHERE chat_id = ? RETURNING id', chatId).length
	})

export interface MessageListRequest {
	chatId: ChatId
	after: MessageId | null
	limit: number
}

/** A chat's messages, newest first, on `messages_chat`. */
export const listMessages = (sql: Sql, { chatId, after, limit }: MessageListRequest): Page<MessageRow> => {
	const rows = sql.all<MessageSqlRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?`, chatId, after ?? BEYOND_ANY_ID, limit + 1).map(toMessage)
	const items = rows.slice(0, limit)
	const last = items.at(-1)
	return { items, nextCursor: rows.length > limit && last ? messageCursor.encode(last.id) : null }
}
