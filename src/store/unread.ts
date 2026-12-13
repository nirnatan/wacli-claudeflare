// Port of wacli's internal/store/unread.go.
import { setChatUnread } from './chats'
import { inList, type SqlBinding, type StoreDb } from './db'
import { uniqueNonEmptyStrings } from './messages-query'
import { boolToInt, trimSpace, unixOf } from './util'

export function clearChatUnreadThrough(db: StoreDb, jid: string, through: Date | null, ids: string[] | null): void {
	clearChatUnread(db, jid, through, ids ?? [], false)
}

export function clearChatUnreadThroughPreservingMarker(db: StoreDb, jid: string, through: Date | null, ids: string[] | null): void {
	clearChatUnread(db, jid, through, ids ?? [], true)
}

function clearChatUnread(db: StoreDb, jidArg: string, through: Date | null, ids: readonly string[], preserveMarker: boolean): void {
	const jid = trimSpace(jidArg)
	if (jid === '') throw new Error('chat JID is required')
	if (through === null) {
		setChatUnread(db, jid, false)
		return
	}
	clearUnreadThrough(db, jid, through, ids, preserveMarker)
}

/** Go's package-level clearChatUnreadThrough, which UpsertMessage also runs inside its transaction. */
export function clearUnreadThrough(db: StoreDb, jid: string, through: Date | null, idsArg: readonly string[], preserveMarker: boolean): void {
	const args: SqlBinding[] = [unixOf(through)]
	let boundary = '0'
	const ids = uniqueNonEmptyStrings(idsArg)
	if (ids.length > 0) {
		const list = inList('msg_id', ids)
		boundary = `(SELECT COALESCE(MAX(rowid),0) FROM messages WHERE chat_jid = ? AND ts = ? AND ${list.sql})`
		args.push(jid, unixOf(through), ...list.args)
	}
	args.push(jid, boolToInt(preserveMarker), jid)
	db.run(
		`
  WITH position AS (SELECT ? AS ts, ${boundary} AS row_id),
  remaining AS (
   SELECT COUNT(*) AS count FROM messages, position
   WHERE chat_jid = ? AND from_me = 0
    AND COALESCE(reaction_to_id, '') = ''
    AND COALESCE(reaction_emoji, '') = ''
    AND revoked = 0 AND deleted_for_me = 0 AND deleted_at IS NULL
    AND (COALESCE(display_text, '') != '(message)' OR TRIM(COALESCE(text, '')) != '')
    AND (messages.ts > position.ts OR (messages.ts = position.ts AND messages.rowid > position.row_id))
  )
  UPDATE chats SET unread_count = MIN(unread_count, remaining.count),
   unread = CASE WHEN ? AND unread_count = 0 AND unread != 0 AND remaining.count > 0
    THEN 1 ELSE MIN(unread_count, remaining.count) > 0 END
  FROM remaining WHERE jid = ?`,
		...args,
	)
}
