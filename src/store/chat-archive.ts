// Port of the parts of wacli's chat_archive.go that UpsertMessage calls.
import type { SqlBinding, StoreDb } from './db'
import { boolToInt } from './util'

export function recordChatArchiveIncoming(
	db: StoreDb,
	jid: string,
	id: string,
	timestamp: Date | null,
	observedMS: number,
	settingObservedMS: number,
	stored: boolean,
): void {
	if (timestamp === null) return
	// Durable Object SQLite binds a JS number as REAL; the casts keep Go's integer division by 1000.
	const ms = timestamp.getTime()
	db.run(
		`UPDATE chats SET archive_incoming_ms=MAX(archive_incoming_ms,?,
 CASE WHEN CAST(? AS INTEGER)/1000=CAST(? AS INTEGER)/1000 THEN ?+1 ELSE 0 END,
 CASE WHEN archive_action_ms/1000=CAST(? AS INTEGER)/1000 THEN archive_action_ms+1 ELSE 0 END,
 COALESCE((SELECT CASE WHEN timestamp_ms/1000=CAST(? AS INTEGER)/1000 THEN timestamp_ms+1 ELSE 0 END
 FROM chat_archive_setting WHERE id=1),0)),
 archive_setting_min_ms=MAX(archive_setting_min_ms,?) WHERE jid=?
 AND NOT EXISTS(SELECT 1 FROM message_payload_purges WHERE chat_jid=? AND msg_id=?)
 AND COALESCE((SELECT (? OR (COALESCE(display_text,'')='(message)' AND TRIM(COALESCE(text,''))=''
 AND COALESCE(media_type,'')='' AND COALESCE(buttons,'')=''))
 AND from_me=0 AND edited=0 AND revoked=0 AND deleted_for_me=0
 AND deleted_at IS NULL AND payload_purged_at IS NULL
 AND COALESCE(reaction_to_id,'')='' AND COALESCE(reaction_emoji,'')=''
 FROM messages WHERE chat_jid=? AND msg_id=?),?)`,
		ms,
		observedMS,
		ms,
		observedMS,
		ms,
		ms,
		settingObservedMS,
		jid,
		jid,
		id,
		boolToInt(stored),
		jid,
		id,
		boolToInt(!stored),
	)
	reconcileChatArchive(db, jid)
}

export function reconcileChatArchive(db: StoreDb, jid: string): void {
	let sql = `UPDATE chats SET archived=0,
 archive_cleared_ms=MAX(archive_cleared_ms,archive_incoming_ms)
 WHERE archive_action_ms > 0
 AND archive_incoming_ms > archive_action_ms
 AND EXISTS(SELECT 1 FROM chat_archive_setting WHERE id=1 AND enabled=1
   AND timestamp_ms >= archive_setting_min_ms
   AND archive_incoming_ms > timestamp_ms)`
	const args: SqlBinding[] = []
	if (jid !== '') {
		sql += ' AND jid=?'
		args.push(jid)
	}
	db.run(sql, ...args)
}
