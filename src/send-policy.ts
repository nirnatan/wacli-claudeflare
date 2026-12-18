import { isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from 'baileys'
import type { Sql } from './db/sql'
import type { ChatRow } from './store/types'

/** At most this many sends per key in an hour, and this many in a day across every key. The owner's numbers (2026-12-18); the bound is the service's, so a shell loop meets it too. */
export const SEND_LIMITS = { perKeyPerHour: 20, perDay: 100 } as const
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/**
 * `key_chats`: the chats a key that sends to listed chats may send to, by JID (both forms of a person where known), never by the reusable chat id.
 * `send_log`: the sends the bound counts, kept for a day, each with the WhatsApp id of its message, which is how `getMessage` knows a message is ours.
 */
export function ensureSendTables(sql: Sql): void {
	sql.run('CREATE TABLE IF NOT EXISTS key_chats (id INTEGER PRIMARY KEY AUTOINCREMENT, key_id INTEGER NOT NULL, jid TEXT NOT NULL, alt_jid TEXT, UNIQUE (key_id, jid))')
	sql.run('CREATE TABLE IF NOT EXISTS send_log (id INTEGER PRIMARY KEY AUTOINCREMENT, key_id INTEGER NOT NULL, at INTEGER NOT NULL, wa_id TEXT NOT NULL)')
}

/** People on either address, and groups: not a bot, a newsletter, a status or a system address. The one rule for what can be listed and what can be sent to. */
export const canSendTo = (jid: string): boolean => Boolean(isPnUser(jid) || isLidUser(jid) || isJidGroup(jid))

/** Whether the JID text a caller gave is the chat's own, in either form: an id alone is reusable and cannot name a chat. */
export function isChatJid(chat: Pick<ChatRow, 'jid' | 'altJid'>, given: string): boolean {
	const jid = jidNormalizedUser(given)
	return jid !== '' && (jid === chat.jid || jid === chat.altJid)
}

/** Whether the chat is on the key's list under either of its forms, on either side. */
export const isListed = (sql: Sql, keyId: number, { jid, altJid }: Pick<ChatRow, 'jid' | 'altJid'>): boolean => {
	const forms = [jid, altJid ?? jid]
	return sql.all('SELECT 1 AS found FROM key_chats WHERE key_id = ? AND (jid IN (?, ?) OR alt_jid IN (?, ?)) LIMIT 1', keyId, ...forms, ...forms).length > 0
}

/** False when the chat is already listed under either form. */
export function listChat(sql: Sql, keyId: number, chat: Pick<ChatRow, 'jid' | 'altJid'>): boolean {
	if (isListed(sql, keyId, chat)) return false
	sql.run('INSERT INTO key_chats (key_id, jid, alt_jid) VALUES (?, ?, ?)', keyId, chat.jid, chat.altJid)
	return true
}

/** False when the key has no such row. The key's id is part of the match, so one key cannot take another's chat off its list. */
export const unlistChat = (sql: Sql, keyId: number, rowId: number): boolean => sql.all('DELETE FROM key_chats WHERE key_id = ? AND id = ? RETURNING id', keyId, rowId).length > 0

/** The list as the account page shows it: each row with the name the store has for the chat under either of its forms. */
export const listedChatNames = (sql: Sql, keyId: number): { row: number; name: string | null }[] =>
	sql.all<{ row: number; name: string | null }>(
		`SELECT k.id AS row, (SELECT COALESCE(c.name, c.group_meta ->> '$.subject') FROM chats c WHERE c.jid = k.jid OR c.alt_jid = k.jid OR c.jid = k.alt_jid LIMIT 1) AS name FROM key_chats k WHERE k.key_id = ? ORDER BY k.id`,
		keyId,
	)

export type SendBound = { ok: true } | { ok: false; retryAfterSeconds: number; which: 'hour' | 'day' }

/**
 * Counts one send against the bound, or says when the bound lets another through. The send is counted before it is made and stays counted when it
 * fails or is refused for waiting too long, so a loop of failures is bounded too. It writes 1 row, and the rows older than a day go with it (a delete is a row each).
 */
export function countSend(sql: Sql, keyId: number, now: number, waId: string): SendBound {
	return sql.transaction((): SendBound => {
		sql.run('DELETE FROM send_log WHERE at <= ?', now - DAY_MS)
		const hour = sql.all<{ at: number }>('SELECT at FROM send_log WHERE key_id = ? AND at > ? ORDER BY at', keyId, now - HOUR_MS)
		if (hour.length >= SEND_LIMITS.perKeyPerHour) return { ok: false, which: 'hour', retryAfterSeconds: Math.max(1, Math.ceil(((hour[hour.length - SEND_LIMITS.perKeyPerHour] as { at: number }).at + HOUR_MS - now) / 1000)) }
		const day = sql.all<{ at: number }>('SELECT at FROM send_log ORDER BY at')
		if (day.length >= SEND_LIMITS.perDay) return { ok: false, which: 'day', retryAfterSeconds: Math.max(1, Math.ceil(((day[day.length - SEND_LIMITS.perDay] as { at: number }).at + DAY_MS - now) / 1000)) }
		sql.run('INSERT INTO send_log (key_id, at, wa_id) VALUES (?, ?, ?)', keyId, now, waId)
		return { ok: true }
	})
}

/** Whether this service sent the message with this WhatsApp id within the day the log is kept: the only messages `getMessage` hands back. */
export const sentByService = (sql: Sql, waId: string, now: number): boolean => sql.all('SELECT 1 AS found FROM send_log WHERE wa_id = ? AND at > ? LIMIT 1', waId, now - DAY_MS).length > 0
