// The row scanning and query building that messages.go, search.go and starred.go share.
// Columns carry aliases because rows arrive keyed by name; Go scans the same columns by position.
import { inList, type Row, type SqlBinding, type StoreDb } from './db'
import { attachMessageDiagnostics } from './message-diagnostics'
import { attachMessageMentions } from './mentions'
import type { Button, Message } from './types'
import { fromUnix, goJsonString, trimSpace } from './util'

/** A scanned message with the row id Go keeps in its unexported rowID field. */
export type ScannedMessage = { message: Message; rowID: number }

/** An SQL text with its positional arguments, built up clause by clause. */
export type Query = { sql: string; args: SqlBinding[] }

const BASE_COLUMNS = `m.rowid AS row_id, m.chat_jid AS chat_jid, COALESCE(c.name,'') AS chat_name, m.msg_id AS msg_id, COALESCE(m.sender_jid,'') AS sender_jid, COALESCE(m.sender_name,'') AS sender_name, m.ts AS ts, m.from_me AS from_me, COALESCE(m.text,'') AS text, COALESCE(m.display_text,'') AS display_text, COALESCE(m.quoted_msg_id,'') AS quoted_msg_id, COALESCE(m.quoted_sender_jid,'') AS quoted_sender_jid, m.is_forwarded AS is_forwarded, m.forwarding_score AS forwarding_score, COALESCE(m.reaction_to_id,'') AS reaction_to_id, COALESCE(m.reaction_emoji,'') AS reaction_emoji, COALESCE(m.media_type,'') AS media_type, COALESCE(m.media_caption,'') AS media_caption, COALESCE(m.filename,'') AS filename, COALESCE(m.mime_type,'') AS mime_type, COALESCE(m.direct_path,'') AS direct_path, COALESCE(m.local_path,'') AS local_path, COALESCE(m.downloaded_at,0) AS downloaded_at, CASE WHEN s.msg_id IS NULL THEN 0 ELSE 1 END AS starred, COALESCE(s.starred_at,0) AS starred_at, m.revoked AS revoked, m.deleted_for_me AS deleted_for_me, COALESCE(m.deleted_at,0) AS deleted_at, COALESCE(m.deletion_reason,'') AS deletion_reason, COALESCE(m.payload_purged_at,0) AS payload_purged_at, m.edited AS edited, COALESCE(m.buttons,'') AS buttons`

const RECEIPT_COLUMNS =
	`(SELECT COUNT(*) FROM message_receipts r WHERE r.chat_jid = m.chat_jid AND r.msg_id = m.msg_id) AS delivered_to, ` +
	`(SELECT COUNT(*) FROM message_receipts r WHERE r.chat_jid = m.chat_jid AND r.msg_id = m.msg_id AND r.status IN ('read','played')) AS read_by`

/** Go's messageSelectColumns; the fresh store always has the receipts table. */
export const messageSelectColumns = (snippet: string): string =>
	`${BASE_COLUMNS}, ${RECEIPT_COLUMNS}, ${trimSpace(snippet) === '' ? "''" : snippet} AS snippet`

/** The select list of sqlc's GetMessage and MessageContext queries, which leave receipts and snippet empty. */
export const SQLC_MESSAGE_COLUMNS = `${BASE_COLUMNS}, 0 AS delivered_to, 0 AS read_by, '' AS snippet`

const BUTTON_FIELDS = [
	['type', 'type'],
	['display_text', 'displayText'],
	['id', 'id'],
	['url', 'url'],
	['phone_number', 'phoneNumber'],
	['description', 'description'],
	['response_type', 'responseType'],
] as const

/** Go's json.Marshal of []Button: struct order, the omitempty tags honoured. */
export function buttonsJson(buttons: readonly Partial<Button>[]): string {
	const one = (b: Partial<Button>): string => {
		const parts = BUTTON_FIELDS.flatMap(([tag, key], i) => {
			const v = b[key] ?? ''
			return i < 2 || v !== '' ? [`"${tag}":${goJsonString(v)}`] : []
		})
		const index = b.index ?? 0
		if (index !== 0) parts.push(`"index":${index}`)
		return `{${parts.join(',')}}`
	}
	return `[${buttons.map(one).join(',')}]`
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Go's `_ = json.Unmarshal(text, &buttons)`: bad JSON or a non-array leaves nil, a non-object element is a zero Button, and a field of the wrong type stays zero. */
function parseButtons(text: string): Button[] | null {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		return null
	}
	if (!Array.isArray(parsed)) return null
	return parsed.map((element) => {
		const o = isRecord(element) ? element : {}
		const str = (tag: string): string => {
			const v = o[tag]
			return typeof v === 'string' ? v : ''
		}
		const index = o.index
		return {
			type: str('type'),
			displayText: str('display_text'),
			id: str('id'),
			url: str('url'),
			phoneNumber: str('phone_number'),
			description: str('description'),
			responseType: str('response_type'),
			index: typeof index === 'number' && Number.isInteger(index) ? index : 0,
		}
	})
}

export function scanMessageRow(r: Row): ScannedMessage {
	const buttons = r.string('buttons')
	return {
		rowID: r.int('row_id'),
		message: {
			diagnostic: null,
			mentionedJIDs: null,
			chatJID: r.string('chat_jid'),
			chatName: r.string('chat_name'),
			msgID: r.string('msg_id'),
			senderJID: r.string('sender_jid'),
			senderName: r.string('sender_name'),
			timestamp: fromUnix(r.int('ts')),
			fromMe: r.bool('from_me'),
			text: r.string('text'),
			displayText: r.string('display_text'),
			quotedMsgID: r.string('quoted_msg_id'),
			quotedSenderJID: r.string('quoted_sender_jid'),
			buttons: buttons === '' ? null : parseButtons(buttons),
			isForwarded: r.bool('is_forwarded'),
			forwardingScore: r.int('forwarding_score') >>> 0,
			reactionToID: r.string('reaction_to_id'),
			reactionEmoji: r.string('reaction_emoji'),
			mediaType: r.string('media_type'),
			mediaCaption: r.string('media_caption'),
			filename: r.string('filename'),
			mimeType: r.string('mime_type'),
			directPath: r.string('direct_path'),
			localPath: r.string('local_path'),
			downloadedAt: fromUnix(r.int('downloaded_at')),
			starred: r.bool('starred'),
			starredAt: fromUnix(r.int('starred_at')),
			edited: r.bool('edited'),
			revoked: r.bool('revoked'),
			deletedForMe: r.bool('deleted_for_me'),
			deletedAt: fromUnix(r.int('deleted_at')),
			deletionReason: r.string('deletion_reason'),
			payloadPurgedAt: fromUnix(r.int('payload_purged_at')),
			deliveredTo: r.int('delivered_to'),
			readBy: r.int('read_by'),
			snippet: r.string('snippet'),
			quotedSenderName: '',
			quotedText: '',
		},
	}
}

/** Go's attachMessageDiagnostics then attachMessageMentions. */
export function attachMessageExtras(db: StoreDb, messages: Message[]): void {
	attachMessageDiagnostics(db, messages)
	attachMessageMentions(db, messages)
}

/** Go's scanMessagesFrom: scan, then attach diagnostics and mentions. */
export function scanMessages(db: StoreDb, q: Query): Message[] {
	const out = db.query(q.sql, q.args, scanMessageRow).map((s) => s.message)
	attachMessageExtras(db, out)
	return out
}

export function uniqueNonEmptyStrings(values: readonly string[]): string[] {
	const out: string[] = []
	for (const raw of values) {
		const value = trimSpace(raw)
		if (value !== '' && !out.includes(value)) out.push(value)
	}
	return out
}

export function appendStringFilter(q: Query, column: string, value: string, values: readonly string[]): void {
	const filterValues = uniqueNonEmptyStrings([value, ...values])
	if (filterValues.length === 0) return
	if (filterValues.length === 1) {
		q.sql += ` AND ${column} = ?`
		q.args.push(...filterValues)
		return
	}
	const list = inList(column, filterValues)
	q.sql += ` AND ${list.sql}`
	q.args.push(...list.args)
}
