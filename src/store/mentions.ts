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

const GO_JSON_KIND = { number: 'number', boolean: 'bool', string: 'string', object: 'object' } as const

/** The JSON kind name in Go's UnmarshalTypeError. */
const goJsonKind = (v: unknown): string => (Array.isArray(v) ? 'array' : GO_JSON_KIND[typeof v as keyof typeof GO_JSON_KIND]) // JSON.parse yields no other typeof

/** Go's json.Unmarshal into []string: null leaves the slice alone and a null element is "". Anything else of the wrong kind is an error. */
function parseJids(data: string): string[] | null {
	const parsed: unknown = JSON.parse(data)
	if (parsed === null) return null
	if (!Array.isArray(parsed)) throw new Error(`json: cannot unmarshal ${goJsonKind(parsed)} into Go value of type []string`)
	return parsed.map((v, i) => {
		if (v === null) return ''
		if (typeof v !== 'string') throw new Error(`json: cannot unmarshal ${goJsonKind(v)} into .${i} of type string`)
		return v
	})
}

export function attachMessageMentions(db: StoreDb, messages: Message[]): void {
	for (const m of messages) {
		const data = db.queryOne(`SELECT jids FROM message_mentions WHERE chat_jid=? AND msg_id=?`, [m.chatJID, m.msgID], (r) => r.string('jids'))
		const jids = data === undefined ? null : parseJids(data)
		if (jids !== null) m.mentionedJIDs = jids
	}
}
