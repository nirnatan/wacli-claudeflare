import type { Row, SqlBinding, StoreDb } from './db'
import { NoRowsError } from './errors'
import { type Chat, type ChatListFilter, type Params, ZERO_CHAT_LIST_FILTER } from './types'
import { boolToInt, daysAgoUnix, fromUnix, likeContains, nullString, trimSpace, unixOf, withZero } from './util'

const CHAT_COLUMNS = `jid, kind, COALESCE(name,'') AS name, COALESCE(last_message_ts,0) AS last_message_ts, COALESCE(archived,0) AS archived, COALESCE(pinned,0) AS pinned, COALESCE(muted_until,0) AS muted_until, COALESCE(unread,0) AS unread, COALESCE(unread_count,0) AS unread_count`

const chatFromRow = (r: Row): Chat => ({
	jid: r.string('jid'),
	kind: r.string('kind'),
	name: r.string('name'),
	lastMessageTS: fromUnix(r.int('last_message_ts')),
	archived: r.bool('archived'),
	pinned: r.bool('pinned'),
	mutedUntil: r.int('muted_until'),
	unread: r.bool('unread'),
	unreadCount: Math.max(r.int('unread_count'), 0),
})

const kindOrUnknown = (kind: string): string => (trimSpace(kind) === '' ? 'unknown' : kind)

export function upsertChat(db: StoreDb, jid: string, kind: string, name: string, lastTS: Date | null): void {
	db.run(
		`INSERT INTO chats(jid, kind, name, last_message_ts)
VALUES(?, ?, ?, ?)
ON CONFLICT(jid) DO UPDATE SET
    kind=excluded.kind,
    name=CASE WHEN excluded.name IS NOT NULL AND excluded.name != '' THEN excluded.name ELSE chats.name END,
    last_message_ts=CASE WHEN excluded.last_message_ts > COALESCE(chats.last_message_ts, 0) THEN excluded.last_message_ts ELSE chats.last_message_ts END`,
		jid,
		kindOrUnknown(kind),
		nullString(name),
		unixOf(lastTS),
	)
}

export function upsertChatMetadata(db: StoreDb, jid: string, kind: string, name: string): void {
	db.run(
		`INSERT INTO chats(jid, kind, name)
VALUES(?, ?, ?)
ON CONFLICT(jid) DO UPDATE SET
    kind=excluded.kind,
    name=CASE WHEN excluded.name IS NOT NULL AND excluded.name != '' THEN excluded.name ELSE chats.name END`,
		jid,
		kindOrUnknown(kind),
		nullString(name),
	)
}

export function listChats(db: StoreDb, query: string, limit: number): Chat[] {
	return listChatsFiltered(db, { query, limit })
}

export function countChats(db: StoreDb): number {
	return db.queryOne('SELECT COUNT(1) AS n FROM chats', [], (r) => r.int('n')) ?? 0
}

export function listChatsFiltered(db: StoreDb, filter: Params<ChatListFilter>): Chat[] {
	const f = withZero(ZERO_CHAT_LIST_FILTER, filter)
	const limit = f.limit <= 0 ? 50 : f.limit
	let q = `SELECT ${CHAT_COLUMNS} FROM chats WHERE 1=1`
	const args: SqlBinding[] = []
	if (trimSpace(f.query) !== '') {
		q += ` AND (LOWER(name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(jid) LIKE LOWER(?) ESCAPE '\\')`
		const needle = likeContains(f.query)
		args.push(needle, needle)
	}
	if (f.archived !== null) {
		q += ' AND archived = ?'
		args.push(boolToInt(f.archived))
	}
	if (f.pinned !== null) {
		q += ' AND pinned = ?'
		args.push(boolToInt(f.pinned))
	}
	if (f.muted !== null) {
		q += f.muted ? ' AND (muted_until = -1 OR muted_until > ?)' : ' AND (muted_until = 0 OR (muted_until > 0 AND muted_until <= ?))'
		args.push(db.nowUnix())
	}
	if (f.unread !== null) q += f.unread ? ' AND unread != 0' : ' AND unread = 0'
	q += ' ORDER BY pinned DESC, last_message_ts DESC LIMIT ?'
	args.push(limit)
	return db.query(q, args, chatFromRow)
}

export function getChat(db: StoreDb, jid: string): Chat {
	const chat = db.queryOne(`SELECT ${CHAT_COLUMNS} FROM chats WHERE jid = ?`, [jid], chatFromRow)
	if (chat === undefined) throw new NoRowsError()
	return chat
}

export function setChatArchived(db: StoreDb, jid: string, archived: boolean): void {
	const unpin = archived ? ', pinned=0' : ''
	db.run(`INSERT INTO chats(jid, kind, archived) VALUES(?, 'unknown', ?) ON CONFLICT(jid) DO UPDATE SET archived=excluded.archived${unpin}`, jid, boolToInt(archived))
}

export function setChatPinned(db: StoreDb, jid: string, pinned: boolean): void {
	db.run(`INSERT INTO chats(jid, kind, pinned) VALUES(?, 'unknown', ?) ON CONFLICT(jid) DO UPDATE SET pinned=excluded.pinned`, jid, boolToInt(pinned))
}

export function setChatMutedUntil(db: StoreDb, jid: string, mutedUntil: number): void {
	db.run(`INSERT INTO chats(jid, kind, muted_until) VALUES(?, 'unknown', ?) ON CONFLICT(jid) DO UPDATE SET muted_until=excluded.muted_until`, jid, mutedUntil)
}

export function setChatUnread(db: StoreDb, jid: string, unread: boolean): void {
	if (unread) {
		db.run(`INSERT INTO chats(jid, kind, unread) VALUES(?, 'unknown', 1) ON CONFLICT(jid) DO UPDATE SET unread=1`, jid)
		return
	}
	db.run(`INSERT INTO chats(jid, kind, unread, unread_count) VALUES(?, 'unknown', 0, 0) ON CONFLICT(jid) DO UPDATE SET unread=0, unread_count=0`, jid)
}

export function setChatUnreadCount(db: StoreDb, jid: string, count: number): void {
	const clamped = Math.max(count, 0)
	db.run(
		`INSERT INTO chats(jid, kind, unread, unread_count) VALUES(?, 'unknown', ?, ?) ON CONFLICT(jid) DO UPDATE SET unread=excluded.unread, unread_count=excluded.unread_count`,
		jid,
		clamped > 0 ? 1 : 0,
		clamped,
	)
}

export function incrementChatUnread(db: StoreDb, jid: string): void {
	db.run(
		`INSERT INTO chats(jid, kind, unread, unread_count)
VALUES(?, 'unknown', 1, 1)
ON CONFLICT(jid) DO UPDATE SET
    unread=1,
    unread_count=COALESCE(chats.unread_count, 0) + 1`,
		jid,
	)
}

export function deleteChat(db: StoreDb, jidArg: string): void {
	const jid = trimSpace(jidArg)
	if (jid === '') throw new Error('chat JID is required')
	db.transaction(() => {
		db.run('DELETE FROM poll_votes WHERE chat_jid = ?', jid)
		db.run('DELETE FROM polls WHERE chat_jid = ?', jid)
		db.run('DELETE FROM message_locations WHERE chat_jid = ?', jid)
		db.run('DELETE FROM starred WHERE chat_jid = ?', jid)
		db.run('DELETE FROM chats WHERE jid = ?', jid)
	})
}

const STALE_CHAT_JIDS_SQL = `
	SELECT jid FROM (
		SELECT
			c.jid,
			CASE
				WHEN COALESCE(MAX(m.ts), 0) > COALESCE(c.last_message_ts, 0) THEN COALESCE(MAX(m.ts), 0)
				ELSE COALESCE(c.last_message_ts, 0)
			END AS activity_ts
		FROM chats c
		LEFT JOIN messages m ON m.chat_jid = c.jid
		GROUP BY c.jid
	)
	WHERE activity_ts > 0 AND activity_ts < ?
`

const requirePositiveDays = (days: number): void => {
	if (days <= 0) throw new Error('days must be positive')
}

export function deleteChatsOlderThan(db: StoreDb, days: number): number {
	requirePositiveDays(days)
	const cutoff = daysAgoUnix(db.now(), days)
	return db.transaction(() => {
		for (const table of ['poll_votes', 'polls', 'starred', 'message_locations']) {
			db.run(`DELETE FROM ${table} WHERE chat_jid IN (${STALE_CHAT_JIDS_SQL})`, cutoff)
		}
		return db.run(`DELETE FROM chats WHERE jid IN (${STALE_CHAT_JIDS_SQL})`, cutoff)
	})
}

export function listChatsOlderThan(db: StoreDb, days: number): Chat[] {
	requirePositiveDays(days)
	return db.query(
		`
		SELECT jid, kind, name, last_message_ts, archived, pinned, muted_until, unread, unread_count
		FROM (
			SELECT
				c.jid,
				c.kind,
				COALESCE(c.name,'') AS name,
				COALESCE(c.last_message_ts,0) AS last_message_ts,
				COALESCE(c.archived,0) AS archived,
				COALESCE(c.pinned,0) AS pinned,
				COALESCE(c.muted_until,0) AS muted_until,
				COALESCE(c.unread,0) AS unread,
				COALESCE(c.unread_count,0) AS unread_count,
				CASE
					WHEN COALESCE(MAX(m.ts), 0) > COALESCE(c.last_message_ts, 0) THEN COALESCE(MAX(m.ts), 0)
					ELSE COALESCE(c.last_message_ts, 0)
				END AS activity_ts
			FROM chats c
			LEFT JOIN messages m ON m.chat_jid = c.jid
			GROUP BY c.jid
		)
		WHERE activity_ts > 0 AND activity_ts < ?
		ORDER BY activity_ts ASC
	`,
		[daysAgoUnix(db.now(), days)],
		chatFromRow,
	)
}

export function countChatMessages(db: StoreDb, jidArg: string): number {
	const jid = trimSpace(jidArg)
	if (jid === '') throw new Error('chat JID is required')
	return db.queryOne('SELECT COUNT(1) AS n FROM messages WHERE chat_jid = ?', [jid], (r) => r.int('n')) ?? 0
}
