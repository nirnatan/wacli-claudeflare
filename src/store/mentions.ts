// Port of the parts of wacli's mentions.go that the message methods call.
import type { StoreDb } from './db'
import type { Message } from './types'
import { boolToInt, goJsonStrings, goTimeUnix, trimSpace } from './util'

export type MentionSource = {
	chatJID: string
	msgID: string
	timestamp: Date | null
	edited: boolean
	text: string
	mediaCaption: string
	displayText: string
	mentionedJIDs: string[] | null
}

export function storeMessageMentions(db: StoreDb, p: MentionSource): void {
	if (p.mentionedJIDs === null) {
		if (!p.edited) return
		db.run(
			`DELETE FROM message_mentions WHERE chat_jid=? AND msg_id=? AND EXISTS
  (SELECT 1 FROM messages WHERE chat_jid=? AND msg_id=? AND max(ts,content_ts,edited_ts)<=? AND edited!=0 AND COALESCE(text,'')=? AND COALESCE(media_caption,'')=? AND COALESCE(display_text,'')=?)`,
			p.chatJID,
			p.msgID,
			p.chatJID,
			p.msgID,
			goTimeUnix(p.timestamp),
			p.text,
			p.mediaCaption,
			trimSpace(p.displayText),
		)
		return
	}
	db.run(
		`INSERT INTO message_mentions SELECT chat_jid,msg_id,? FROM messages
 WHERE chat_jid=? AND msg_id=? AND deleted_at IS NULL AND payload_purged_at IS NULL AND revoked=0 AND deleted_for_me=0
 AND max(ts,content_ts,edited_ts)<=? AND (edited=0 OR ?=1)
 AND COALESCE(text,'')=? AND COALESCE(media_caption,'')=? AND COALESCE(display_text,'')=?
 ON CONFLICT(chat_jid,msg_id) DO UPDATE SET jids=excluded.jids`,
		goJsonStrings(p.mentionedJIDs),
		p.chatJID,
		p.msgID,
		goTimeUnix(p.timestamp),
		boolToInt(p.edited),
		p.text,
		p.mediaCaption,
		trimSpace(p.displayText),
	)
}

const parseJids = (data: string): string[] => {
	const parsed: unknown = JSON.parse(data)
	if (!Array.isArray(parsed)) throw new Error('json: cannot unmarshal into []string')
	return parsed.map((v) => {
		if (typeof v !== 'string') throw new Error('json: cannot unmarshal into string')
		return v
	})
}

export function attachMessageMentions(db: StoreDb, messages: Message[]): void {
	for (const m of messages) {
		const data = db.queryOne(`SELECT jids FROM message_mentions WHERE chat_jid=? AND msg_id=?`, [m.chatJID, m.msgID], (r) => r.string('jids'))
		if (data !== undefined) m.mentionedJIDs = parseJids(data)
	}
}
