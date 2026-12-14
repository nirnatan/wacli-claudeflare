import { isJidBroadcast, isJidGroup, isJidNewsletter, isLidUser, jidNormalizedUser } from 'baileys'
import { inList } from '../db/sql'
import type { Sql } from '../db/sql'
import { chatCursor, pageSize, toPage } from './ids'
import type { ChatCursor } from './ids'
import { rowOfFirst, setClause } from './rows'
import type { ChatId, ChatKind, ChatPatch, ChatRow, Filled, GroupMeta, Page, Resolved } from './types'

const COLUMNS =
	'id, jid, alt_jid AS altJid, kind, name, last_message_at AS lastMessageAt, unread_count AS unreadCount, archived, pinned_at AS pinnedAt, muted_until AS mutedUntil, group_meta AS groupMeta, updated_at AS updatedAt'

interface ChatSqlRow {
	id: number
	jid: string
	altJid: string | null
	kind: string
	name: string | null
	lastMessageAt: number
	unreadCount: number
	archived: number
	pinnedAt: number | null
	mutedUntil: number | null
	groupMeta: string | null
	updatedAt: number
	[column: string]: SqlStorageValue
}

const toChat = (row: ChatSqlRow): ChatRow => ({
	...row,
	id: row.id as ChatId,
	kind: row.kind as ChatKind, // a CHECK constraint holds the column to ChatKind
	archived: row.archived === 1,
	groupMeta: row.groupMeta === null ? null : (JSON.parse(row.groupMeta) as GroupMeta), // only updateChat writes this column, from a GroupMeta
})

/** Every JID passes through `jidNormalizedUser` (it drops the device, and an invalid JID becomes ''), then duplicates go. */
export const normalizeJids = (jids: readonly (string | null | undefined)[]): string[] =>
	[...new Set(jids.map((jid) => jidNormalizedUser(jid ?? undefined)).filter((jid) => jid !== ''))]

export const chatKindOf = (jid: string): ChatKind => (isJidGroup(jid) ? 'group' : isJidNewsletter(jid) ? 'newsletter' : isJidBroadcast(jid) ? 'broadcast' : 'dm')

const otherForm = (a: string, b: string): boolean => Boolean(isLidUser(a)) !== Boolean(isLidUser(b))

export const getChat = (sql: Sql, id: ChatId): ChatRow | null => {
	const row = sql.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats WHERE id = ?`, id)[0]
	return row ? toChat(row) : null
}

const matching = (sql: Sql, candidates: readonly string[]): ChatRow[] => {
	const byJid = inList('jid', candidates)
	const byAlt = inList('alt_jid', candidates)
	return sql.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats WHERE ${byJid.sql} OR ${byAlt.sql}`, ...byJid.args, ...byAlt.args).map(toChat)
}

/** The chat any of these JIDs belongs to. When they match two rows (`split`), the row of the first JID that matches wins; rows are never merged. */
export const findChat = (sql: Sql, jids: readonly string[]): { row: ChatRow; split: boolean } | null => {
	const candidates = normalizeJids(jids)
	const rows = matching(sql, candidates)
	const row = rowOfFirst(candidates, rows, (r, jid) => r.jid === jid || r.altJid === jid)
	return row ? { row, split: rows.length > 1 } : null
}

/** Every chat any of these JIDs belongs to, newest activity first: a split leaves two rows for one person, and a lookup shows both. */
export const findChats = (sql: Sql, jids: readonly (string | null | undefined)[]): ChatRow[] => matching(sql, normalizeJids(jids)).sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.id - a.id)

/** The chats with these ids, in no order; an id nothing has is left out. */
export const getChats = (sql: Sql, ids: readonly ChatId[]): ChatRow[] => {
	const list = inList('id', ids)
	return sql.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats WHERE ${list.sql}`, ...list.args).map(toChat)
}

/** Gives a found one-to-one chat the other JID form when it has none. A split fills nothing, and another row holding that form makes a split. */
const fillAlt = (sql: Sql, { row, split }: { row: ChatRow; split: boolean }, candidates: readonly string[], now: number): Filled<ChatRow> => {
	const alt = row.kind === 'dm' && row.altJid === null && !split ? candidates.find((c) => otherForm(c, row.jid)) : undefined
	if (alt === undefined) return { row, changed: false, split }
	sql.run('UPDATE chats SET alt_jid = ?, updated_at = ? WHERE id = ?', alt, now, row.id)
	return { row: { ...row, altJid: alt, updatedAt: now }, changed: true, split }
}

/**
 * Finds the chat for a one-to-one chat's JIDs, or a group's, newsletter's or broadcast list's one JID, or creates it. A new one-to-one row
 * takes the first JID as its `jid` and the first of the other form as its `alt_jid`. Only the first JID counts for any other kind.
 */
export const ensureChat = (sql: Sql, jids: readonly string[], now: number): Resolved<ChatRow> => {
	const normalized = normalizeJids(jids)
	const [first] = normalized
	if (first === undefined) throw new RangeError('a chat needs a valid JID')
	const kind = chatKindOf(first)
	const candidates = kind === 'dm' ? normalized.filter((jid) => chatKindOf(jid) === 'dm') : [first]
	const found = findChat(sql, candidates)
	if (found) {
		const { row, split } = fillAlt(sql, found, candidates, now)
		return { row, created: false, split }
	}
	const alt = candidates.find((c) => otherForm(c, first)) ?? null
	const [row] = sql.all<ChatSqlRow>(`INSERT INTO chats (jid, alt_jid, kind, updated_at) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`, first, alt, kind, now)
	return { row: toChat(row as ChatSqlRow), created: true, split: false } // RETURNING gives the row it inserted
}

/** For `lid-mapping.update`: fills the other form on the one-to-one chat that has either, and never creates a row. Null when no chat has either form. */
export const fillChatJids = (sql: Sql, mapping: { lid: string; pn: string }, now: number): Filled<ChatRow> | null => {
	const candidates = normalizeJids([mapping.lid, mapping.pn])
	const found = findChat(sql, candidates)
	return found ? fillAlt(sql, found, candidates, now) : null
}

/** The unread count a patch asks for, floored at 0; a count that is not a whole number is refused, since it would store as NULL or a fraction. */
const unreadOf = (count: number | undefined): number | undefined => {
	if (count !== undefined && !Number.isSafeInteger(count)) throw new RangeError('an unread count is a whole number')
	return count === undefined ? undefined : Math.max(count, 0)
}

const json = (value: GroupMeta | null): string | null => (value === null ? null : JSON.stringify(value))

/** Writes only the columns that differ, so a repeat of the same update writes no rows. `lastMessageAt` only rises. */
export const updateChat = (sql: Sql, id: ChatId, patch: ChatPatch, now: number): ChatRow | null => {
	const current = getChat(sql, id)
	if (current === null) return null
	const set = setClause([
		['name', patch.name, current.name],
		['last_message_at', patch.lastMessageAt !== undefined && patch.lastMessageAt > current.lastMessageAt ? patch.lastMessageAt : undefined, current.lastMessageAt],
		['unread_count', unreadOf(patch.unreadCount), current.unreadCount],
		['archived', patch.archived === undefined ? undefined : Number(patch.archived), Number(current.archived)],
		['pinned_at', patch.pinnedAt, current.pinnedAt],
		['muted_until', patch.mutedUntil, current.mutedUntil],
		['group_meta', patch.groupMeta === undefined ? undefined : json(patch.groupMeta), json(current.groupMeta)],
	])
	if (set === null) return current
	sql.run(`UPDATE chats SET ${set.sql}, updated_at = ? WHERE id = ?`, ...set.args, now, id)
	return getChat(sql, id) // RETURNING counted the same 3 rows read (measured)
}

/** Whether any group chat lacks a name or its stored details: a scan of the chats until one is found, so a run that asks is one read of every chat when none is. */
export const hasIncompleteGroup = (sql: Sql): boolean => sql.all("SELECT 1 FROM chats WHERE kind = 'group' AND (name IS NULL OR group_meta IS NULL) LIMIT 1").length > 0

/**
 * Every chat for a search by name, in one pass over the table, with no member list: a group's name is the chat's own or else the subject of its stored
 * details, so `groupMeta` is null here and the whole of the table's rows are the read.
 */
export const allChats = (sql: Sql): ChatRow[] =>
	sql
		.all<ChatSqlRow>(
			`SELECT id, jid, alt_jid AS altJid, kind, COALESCE(name, group_meta ->> '$.subject') AS name, last_message_at AS lastMessageAt, unread_count AS unreadCount, archived, pinned_at AS pinnedAt, muted_until AS mutedUntil, NULL AS groupMeta, updated_at AS updatedAt FROM chats`,
		)
		.map(toChat)

export interface ChatListRequest {
	kind?: ChatKind
	unread?: boolean // only chats with a message not yet read; the index is by activity, so the rows are checked one by one
	after: ChatCursor | null
	limit: number
}

/** Newest activity first, then newest row, on `chats_recent`. */
export const listChats = (sql: Sql, { kind, unread, after, limit }: ChatListRequest): Page<ChatRow> => {
	const size = pageSize(limit)
	const where: string[] = []
	const args: SqlStorageValue[] = []
	if (after) {
		where.push('(last_message_at, id) < (?, ?)')
		args.push(after.lastMessageAt, after.id)
	}
	if (kind) {
		where.push('kind = ?')
		args.push(kind)
	}
	if (unread) where.push('unread_count > 0')
	const rows = sql
		.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY last_message_at DESC, id DESC LIMIT ?`, ...args, size + 1)
		.map(toChat)
	return toPage(rows, size, (last) => chatCursor.encode({ lastMessageAt: last.lastMessageAt, id: last.id }))
}
