// Port of wacli's internal/store/messages.go.
import { recordChatArchiveIncoming } from './chat-archive'
import { inList, type SqlBinding, type StoreDb } from './db'
import { NoRowsError } from './errors'
import { storeMessageMentions } from './mentions'
import {
	appendStringFilter,
	attachMessageExtras,
	buttonsJson,
	messageSelectColumns,
	type Query,
	SQLC_MESSAGE_COLUMNS,
	scanMessageRow,
	scanMessages,
	uniqueNonEmptyStrings,
} from './messages-query'
import * as sql from './messages-sql'
import type { ListMessagesParams, Message, MessageInfo, UpsertMessageParams } from './types'
import { clearUnreadThrough } from './unread'
import { boolToInt, fromUnix, nullString, nullStringIfEmpty, trimSpace, unixOf } from './util'

export const DELETED_MESSAGE_DISPLAY_TEXT = 'This message was deleted'
export const DELETED_FOR_ME_MESSAGE_DISPLAY_TEXT = 'This message was deleted for me'
export const MESSAGE_DELETION_REASON_WHATSAPP_REVOKE = 'whatsapp-revoke'
export const MESSAGE_DELETION_REASON_WHATSAPP_DELETE_FOR_ME = 'whatsapp-delete-for-me'
export const MESSAGE_DELETION_REASON_EXPLICIT = 'explicit-message-delete'

const upsertZero = (p: UpsertMessageParams) => ({
	mentionedJIDs: p.mentionedJIDs ?? null,
	archiveIncoming: p.archiveIncoming ?? false,
	archiveObservedMS: p.archiveObservedMS ?? 0,
	archiveSettingObservedMS: p.archiveSettingObservedMS ?? 0,
	chatJID: p.chatJID ?? '',
	chatName: p.chatName ?? '',
	msgID: p.msgID ?? '',
	senderJID: p.senderJID ?? '',
	senderName: p.senderName ?? '',
	timestamp: p.timestamp ?? null,
	fromMe: p.fromMe ?? false,
	text: p.text ?? '',
	displayText: p.displayText ?? '',
	quotedMsgID: p.quotedMsgID ?? '',
	quotedSenderJID: p.quotedSenderJID ?? '',
	buttons: p.buttons ?? [],
	isForwarded: p.isForwarded ?? false,
	forwardingScore: p.forwardingScore ?? 0,
	reactionToID: p.reactionToID ?? '',
	reactionEmoji: p.reactionEmoji ?? '',
	mediaType: p.mediaType ?? '',
	mediaCaption: p.mediaCaption ?? '',
	filename: p.filename ?? '',
	mimeType: p.mimeType ?? '',
	directPath: p.directPath ?? '',
	mediaKey: p.mediaKey ?? null,
	fileSHA256: p.fileSHA256 ?? null,
	fileEncSHA256: p.fileEncSHA256 ?? null,
	fileLength: p.fileLength ?? 0,
	edited: p.edited ?? false,
	revoked: p.revoked ?? false,
	deletedForMe: p.deletedForMe ?? false,
	deletedAt: p.deletedAt ?? null,
	deletionReason: p.deletionReason ?? '',
	skipOwnReadMark: p.skipOwnReadMark ?? false,
})

type Upsert = ReturnType<typeof upsertZero>

export function upsertMessage(db: StoreDb, input: UpsertMessageParams): void {
	const p = upsertZero(input)
	let deletedAt: number | null = null
	if (p.revoked || p.deletedForMe || p.deletedAt !== null) {
		p.deletedAt ??= p.timestamp ?? db.now()
		deletedAt = unixOf(p.deletedAt)
		if (trimSpace(p.deletionReason) === '') {
			if (p.deletedForMe) p.deletionReason = MESSAGE_DELETION_REASON_WHATSAPP_DELETE_FOR_ME
			else if (p.revoked) p.deletionReason = MESSAGE_DELETION_REASON_WHATSAPP_REVOKE
			else p.deletionReason = MESSAGE_DELETION_REASON_EXPLICIT
		}
	}
	const bindings: SqlBinding[] = [
		p.chatJID,
		nullString(p.chatName),
		p.msgID,
		nullString(p.senderJID),
		nullString(p.senderName),
		unixOf(p.timestamp),
		boolToInt(p.fromMe),
		nullStringIfEmpty(p.text), // raw content keeps its surrounding whitespace
		nullString(p.displayText),
		nullString(p.quotedMsgID),
		nullString(p.quotedSenderJID),
		boolToInt(p.isForwarded),
		p.forwardingScore,
		nullString(p.reactionToID),
		nullString(p.reactionEmoji),
		nullString(p.mediaType),
		nullStringIfEmpty(p.mediaCaption),
		nullString(p.filename),
		nullString(p.mimeType),
		nullString(p.directPath),
		p.mediaKey,
		p.fileSHA256,
		p.fileEncSHA256,
		p.fileLength,
		boolToInt(p.revoked),
		boolToInt(p.deletedForMe),
		deletedAt,
		nullString(p.deletionReason),
		boolToInt(p.edited),
		p.edited ? unixOf(p.timestamp) : 0,
		p.buttons.length > 0 ? buttonsJson(p.buttons) : null,
		trimSpace(p.chatJID),
		trimSpace(p.msgID),
	]
	let markRead = marksChatRead(p)
	if (!p.archiveIncoming && !markRead && p.mentionedJIDs === null && !p.edited) {
		db.run(sql.UPSERT_MESSAGE, ...bindings)
		return
	}
	db.transaction(() => {
		if (p.archiveIncoming) {
			recordChatArchiveIncoming(db, p.chatJID, p.msgID, p.timestamp, p.archiveObservedMS, p.archiveSettingObservedMS, false)
		} else {
			db.run(`UPDATE chats SET unread = unread WHERE jid = ?`, p.chatJID) // Go takes the writer lock first
		}
		if (markRead) markRead = !ownReplyStored(db, p.chatJID, p.msgID)
		db.run(sql.UPSERT_MESSAGE, ...bindings)
		storeMessageMentions(db, p)
		if (markRead) clearUnreadThrough(db, p.chatJID, p.timestamp, [p.msgID], true)
	})
}

/** Whether storing this row means the account answered the chat. */
function marksChatRead(p: Upsert): boolean {
	return (
		p.fromMe &&
		!p.skipOwnReadMark &&
		p.timestamp !== null &&
		trimSpace(p.chatJID) !== '' &&
		!p.edited &&
		!p.revoked &&
		!p.deletedForMe &&
		p.deletedAt === null &&
		trimSpace(p.reactionToID) === '' &&
		trimSpace(p.reactionEmoji) === '' &&
		(p.displayText !== '(message)' || trimSpace(p.text) !== '')
	)
}

function ownReplyStored(db: StoreDb, chatJID: string, msgID: string): boolean {
	const one = db.queryOne(
		`SELECT 1 AS one FROM messages WHERE chat_jid = ? AND msg_id = ? AND from_me = 1 AND (revoked != 0 OR deleted_for_me != 0 OR deleted_at IS NOT NULL OR (COALESCE(reaction_to_id,'') = '' AND COALESCE(reaction_emoji,'') = '' AND (COALESCE(display_text,'') != '(message)' OR TRIM(COALESCE(text,'')) != '')))`,
		[trimSpace(chatJID), trimSpace(msgID)],
		(r) => r.int('one'),
	)
	return one !== undefined
}

export function markMessageRevoked(db: StoreDb, chatJID: string, msgID: string): void {
	const n = db.run(sql.MARK_MESSAGE_REVOKED, db.nowUnix(), nullString(MESSAGE_DELETION_REASON_WHATSAPP_REVOKE), trimSpace(chatJID), trimSpace(msgID))
	if (n === 0) throw new NoRowsError()
}

const requireIds = (chatJIDArg: string, msgIDArg: string): { chatJID: string; msgID: string } => {
	const chatJID = trimSpace(chatJIDArg)
	const msgID = trimSpace(msgIDArg)
	if (chatJID === '') throw new Error('chat JID is required')
	if (msgID === '') throw new Error('message ID is required')
	return { chatJID, msgID }
}

export function markMessageDeletedForMe(
	db: StoreDb,
	chatJIDArg: string,
	msgIDArg: string,
	senderJID: string,
	fromMe: boolean,
	deletedAtArg: Date | null,
): void {
	const { chatJID, msgID } = requireIds(chatJIDArg, msgIDArg)
	const deletedAt = deletedAtArg ?? db.now()
	const n = db.run(sql.MARK_MESSAGE_DELETED_FOR_ME, unixOf(deletedAt), nullString(MESSAGE_DELETION_REASON_WHATSAPP_DELETE_FOR_ME), chatJID, msgID)
	if (n > 0) return
	upsertMessage(db, { chatJID, msgID, senderJID, timestamp: deletedAt, fromMe, deletedForMe: true, deletedAt })
}

export function markMessageDeletedForMePreserveMedia(db: StoreDb, chatJIDArg: string, msgIDArg: string): void {
	const { chatJID, msgID } = requireIds(chatJIDArg, msgIDArg)
	const n = db.run(sql.MARK_MESSAGE_DELETED_FOR_ME_PRESERVE_MEDIA, db.nowUnix(), nullString(MESSAGE_DELETION_REASON_WHATSAPP_DELETE_FOR_ME), chatJID, msgID)
	if (n === 0) throw new NoRowsError()
}

export function clearMessageLocalMedia(db: StoreDb, chatJIDArg: string, msgIDArg: string): void {
	const chatJID = trimSpace(chatJIDArg)
	const msgID = trimSpace(msgIDArg)
	db.transaction(() => {
		const n = db.run(`UPDATE messages SET local_path = NULL, downloaded_at = NULL WHERE chat_jid = ? AND msg_id = ?`, chatJID, msgID)
		if (n === 0) throw new NoRowsError()
		db.run(`DELETE FROM message_local_media_aliases WHERE chat_jid = ? AND msg_id = ?`, chatJID, msgID)
	})
}

export function messageLocalMediaPaths(db: StoreDb, chatJIDArg: string, msgIDArg: string): string[] {
	const chatJID = trimSpace(chatJIDArg)
	const msgID = trimSpace(msgIDArg)
	return db.query(
		`
		SELECT local_path FROM messages
		WHERE chat_jid = ? AND msg_id = ? AND COALESCE(local_path, '') != ''
		UNION
		SELECT local_path FROM message_local_media_aliases
		WHERE chat_jid = ? AND msg_id = ? AND COALESCE(local_path, '') != ''
		ORDER BY 1
	`,
		[chatJID, msgID, chatJID, msgID],
		(r) => r.string('local_path'),
	)
}

export function updateMessageText(db: StoreDb, chatJID: string, msgID: string, text: string): void {
	db.transaction(() => {
		const n = db.run(sql.UPDATE_MESSAGE_TEXT, nullStringIfEmpty(text), nullString(text), trimSpace(chatJID), trimSpace(msgID))
		if (n === 0) throw new NoRowsError()
		db.run(`DELETE FROM message_mentions WHERE chat_jid=? AND msg_id=?`, trimSpace(chatJID), trimSpace(msgID))
	})
}

export const ERR_MESSAGE_NOT_TOMBSTONED = 'message is not tombstoned'

export function purgeMessage(db: StoreDb, chatJIDArg: string, msgIDArg: string): void {
	const { chatJID, msgID } = requireIds(chatJIDArg, msgIDArg)
	db.transaction(() => {
		const row = db.queryOne(`SELECT deleted_at, deletion_reason FROM messages WHERE chat_jid = ? AND msg_id = ?`, [chatJID, msgID], (r) => ({
			deletedAt: r.nullableInt('deleted_at'),
			deletionReason: r.string('deletion_reason'),
		}))
		if (row === undefined) throw new NoRowsError()
		if (row.deletedAt === null) throw new Error(ERR_MESSAGE_NOT_TOMBSTONED)
		const deletionReason = trimSpace(row.deletionReason) === '' ? MESSAGE_DELETION_REASON_EXPLICIT : row.deletionReason
		const purgedAt = db.nowUnix()
		db.run(
			`
		INSERT INTO message_payload_purges(chat_jid, msg_id, purged_at, deleted_at, deletion_reason)
		VALUES(?, ?, ?, ?, ?)
		ON CONFLICT(chat_jid, msg_id) DO UPDATE SET
			purged_at = min(message_payload_purges.purged_at, excluded.purged_at),
			deleted_at = min(message_payload_purges.deleted_at, excluded.deleted_at),
			deletion_reason = COALESCE(NULLIF(message_payload_purges.deletion_reason, ''), excluded.deletion_reason)
	`,
			chatJID,
			msgID,
			purgedAt,
			row.deletedAt,
			deletionReason,
		)
		db.run(`DELETE FROM poll_votes WHERE chat_jid = ? AND (poll_msg_id = ? OR vote_msg_id = ?)`, chatJID, msgID, msgID)
		for (const stmt of [
			`DELETE FROM polls WHERE chat_jid = ? AND msg_id = ?`,
			`DELETE FROM starred WHERE chat_jid = ? AND msg_id = ?`,
			`DELETE FROM message_local_media_aliases WHERE chat_jid = ? AND msg_id = ?`,
			`DELETE FROM message_locations WHERE chat_jid = ? AND msg_id = ?`,
		]) {
			db.run(stmt, chatJID, msgID)
		}
		db.run(
			`
		UPDATE messages SET
			chat_name = NULL,
			sender_jid = NULL,
			sender_name = NULL,
			text = NULL,
			display_text = NULL,
			quoted_msg_id = NULL,
			quoted_sender_jid = NULL,
			is_forwarded = 0,
			forwarding_score = 0,
			reaction_to_id = NULL,
			reaction_emoji = NULL,
			media_type = NULL,
			media_caption = NULL,
			filename = NULL,
			mime_type = NULL,
			direct_path = NULL,
			media_key = NULL,
			file_sha256 = NULL,
			file_enc_sha256 = NULL,
			file_length = NULL,
			local_path = NULL,
			downloaded_at = NULL,
			media_unavailable_at = NULL,
			edited = 0,
			edited_ts = 0,
			buttons = NULL,
			payload_purged_at = COALESCE(payload_purged_at, ?)
		WHERE chat_jid = ? AND msg_id = ?
	`,
			purgedAt,
			chatJID,
			msgID,
		)
	})
}

/** Go's unexported messagePageKey: where the next page of a listing starts. */
export type MessagePageKey = { ts: number; row: number; score: number }

const LIST_FROM = `
		FROM messages m
		LEFT JOIN chats c ON c.jid = m.chat_jid
		LEFT JOIN starred s ON s.chat_jid = m.chat_jid AND s.msg_id = m.msg_id
		WHERE m.deleted_at IS NULL`

export function listMessages(db: StoreDb, p: ListMessagesParams, key: MessagePageKey | null = null): Message[] {
	const limit = (p.limit ?? 0) <= 0 ? 50 : (p.limit ?? 50)
	const asc = p.asc ?? false
	const filter = messageFilter(p, key)
	const order = asc ? ' ORDER BY m.ts ASC, m.rowid ASC' : ' ORDER BY m.ts DESC, m.rowid DESC'
	const q: Query = { sql: `SELECT ${messageSelectColumns('')}${LIST_FROM}`, args: [] }
	const chats = uniqueNonEmptyStrings([p.chatJID ?? '', ...(p.chatJIDs ?? [])])
	if (chats.length > 1) {
		// Go's UNION ALL of one subquery per JID, run one by one: Durable Object SQLite caps a compound SELECT at 5 terms.
		const rowids = chats.flatMap((chat) =>
			db.query(`SELECT m.rowid AS rid${LIST_FROM} AND m.chat_jid = ?${filter.sql}${order} LIMIT ?`, [chat, ...filter.args, limit], (r) => r.int('rid')),
		)
		const list = inList('m.rowid', rowids)
		q.sql += ` AND ${list.sql}`
		q.args.push(...list.args)
	} else {
		appendStringFilter(q, 'm.chat_jid', p.chatJID ?? '', p.chatJIDs ?? [])
		q.sql += filter.sql
		q.args.push(...filter.args)
	}
	q.sql += `${order} LIMIT ?`
	q.args.push(limit)
	return scanMessages(db, q).map((s) => s.message)
}

function messageFilter(p: ListMessagesParams, key: MessagePageKey | null): Query {
	const q: Query = { sql: '', args: [] }
	if (key !== null) {
		const op = p.asc ? '>' : '<'
		q.sql += ` AND (m.ts${op}? OR (m.ts=? AND m.rowid${op}?))`
		q.args.push(key.ts, key.ts, key.row)
	}
	if (p.after != null) {
		q.sql += ' AND m.ts > ?'
		q.args.push(unixOf(p.after))
	}
	if (p.before != null) {
		q.sql += ' AND m.ts < ?'
		q.args.push(unixOf(p.before))
	}
	const sender = trimSpace(p.senderJID ?? '')
	if (sender !== '') {
		q.sql += ' AND m.sender_jid = ?'
		q.args.push(sender)
	}
	if (p.fromMe != null) {
		q.sql += ' AND m.from_me = ?'
		q.args.push(boolToInt(p.fromMe))
	}
	if (p.forwarded) q.sql += ' AND m.is_forwarded = 1'
	if (p.starred) q.sql += ' AND s.msg_id IS NOT NULL'
	return q
}

const SQLC_FROM = `
FROM messages m
LEFT JOIN chats c ON c.jid = m.chat_jid
LEFT JOIN starred s ON s.chat_jid = m.chat_jid AND s.msg_id = m.msg_id`

function getScannedMessage(db: StoreDb, chatJID: string, msgID: string): { message: Message; rowID: number } {
	const scanned = db.queryOne(`SELECT ${SQLC_MESSAGE_COLUMNS}${SQLC_FROM}
WHERE m.chat_jid = ? AND m.msg_id = ?`, [chatJID, msgID], scanMessageRow)
	if (scanned === undefined) throw new NoRowsError()
	attachMessageExtras(db, [scanned.message])
	return scanned
}

export function getMessage(db: StoreDb, chatJID: string, msgID: string): Message {
	return getScannedMessage(db, chatJID, msgID).message
}

export function countMessages(db: StoreDb): number {
	return db.queryOne(sql.COUNT_MESSAGES, [], (r) => r.int('COUNT(1)')) ?? 0
}

function messageInfo(db: StoreDb, query: string, args: SqlBinding[]): MessageInfo {
	const info = db.queryOne(query, args, (r) => ({
		chatJID: r.string('chat_jid'),
		msgID: r.string('msg_id'),
		timestamp: fromUnix(r.int('ts')),
		fromMe: r.bool('from_me'),
		senderJID: r.string("COALESCE(m.sender_jid,'')"),
		senderName: r.string("COALESCE(m.sender_name,'')"),
	}))
	if (info === undefined) throw new NoRowsError()
	return info
}

const requireChat = (chatJIDArg: string): string => {
	const chatJID = trimSpace(chatJIDArg)
	if (chatJID === '') throw new Error('chat JID is required')
	return chatJID
}

export function getOldestMessageInfo(db: StoreDb, chatJID: string): MessageInfo {
	return messageInfo(db, sql.GET_OLDEST_MESSAGE_INFO, [requireChat(chatJID)])
}

export function getLatestMessageInfo(db: StoreDb, chatJID: string): MessageInfo {
	return messageInfo(db, sql.GET_LATEST_MESSAGE_INFO, [requireChat(chatJID)])
}

export function getNextMessageInfo(db: StoreDb, chatJID: string, msgID: string): MessageInfo {
	return messageInfo(db, sql.GET_NEXT_MESSAGE_INFO, [requireChat(chatJID), msgID])
}

export function messageContext(db: StoreDb, chatJID: string, msgID: string, beforeArg: number, afterArg: number): Message[] {
	const before = Math.max(beforeArg, 0)
	const after = Math.max(afterArg, 0)
	const target = getScannedMessage(db, chatJID, msgID)
	const ts = unixOf(target.message.timestamp)
	const window = (cmp: '<' | '>', dir: 'ASC' | 'DESC', limit: number): Message[] =>
		db
			.query(
				`SELECT ${SQLC_MESSAGE_COLUMNS}${SQLC_FROM}
WHERE m.chat_jid = ? AND m.deleted_at IS NULL AND (m.ts ${cmp} ? OR (m.ts = ? AND m.rowid ${cmp} ?))
ORDER BY m.ts ${dir}, m.rowid ${dir}
LIMIT ?`,
				[chatJID, ts, ts, target.rowID, limit],
				scanMessageRow,
			)
			.map((s) => s.message)
	const beforeMessages = window('<', 'DESC', before).reverse()
	const afterMessages = window('>', 'ASC', after)
	const out = [...beforeMessages, target.message, ...afterMessages]
	attachMessageExtras(db, out)
	return out
}
