import { isJidBroadcast, isJidGroup, isJidNewsletter, isLidUser, jidNormalizedUser } from 'baileys'
import { inList } from '../db/sql'
import type { Sql } from '../db/sql'
import { chatCursor } from './ids'
import type { ChatCursor } from './ids'
import type { ChatId, ChatKind, ChatPatch, ChatRow, GroupMeta, Page, Resolved } from './types'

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
export const normalizeJids = (jids: readonly string[]): string[] => [...new Set(jids.map((jid) => jidNormalizedUser(jid)).filter((jid) => jid !== ''))]

export const chatKindOf = (jid: string): ChatKind => (isJidGroup(jid) ? 'group' : isJidNewsletter(jid) ? 'newsletter' : isJidBroadcast(jid) ? 'broadcast' : 'dm')

const otherForm = (a: string, b: string): boolean => Boolean(isLidUser(a)) !== Boolean(isLidUser(b))

export const getChat = (sql: Sql, id: ChatId): ChatRow | null => {
	const row = sql.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats WHERE id = ?`, id)[0]
	return row ? toChat(row) : null
}

/**
 * The chat any of these JIDs belongs to, the first JID that matches deciding which when they match two (`split`). The JIDs
 * go in the order the caller trusts them. Two rows are never merged: a mapping that joins them changes neither.
 */
export const findChat = (sql: Sql, jids: readonly string[]): { row: ChatRow; split: boolean } | null => {
	const candidates = normalizeJids(jids)
	const byJid = inList('jid', candidates)
	const byAlt = inList('alt_jid', candidates)
	const rows = sql.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats WHERE ${byJid.sql} OR ${byAlt.sql}`, ...byJid.args, ...byAlt.args).map(toChat)
	for (const candidate of candidates) {
		const row = rows.find((r) => r.jid === candidate || r.altJid === candidate)
		if (row) return { row, split: rows.length > 1 }
	}
	return null
}

/**
 * Finds the chat for a one-to-one chat's JIDs or a group's one, or creates it. A new one-to-one row takes the first JID as its `jid` and
 * the first JID of the other form as its `alt_jid`; a found one with no `alt_jid` is given the other form if it has one. A row's `jid` never changes.
 */
export const ensureChat = (sql: Sql, jids: readonly string[], now: number): Resolved<ChatRow> => {
	const candidates = normalizeJids(jids)
	const [first] = candidates
	if (first === undefined) throw new RangeError('a chat needs a valid JID')
	const found = findChat(sql, candidates)
	const kind = chatKindOf(first)
	if (!found) {
		const alt = kind === 'dm' ? (candidates.find((c) => otherForm(c, first)) ?? null) : null
		const [row] = sql.all<ChatSqlRow>(`INSERT INTO chats (jid, alt_jid, kind, updated_at) VALUES (?, ?, ?, ?) RETURNING ${COLUMNS}`, first, alt, kind, now)
		return { row: toChat(row as ChatSqlRow), created: true, split: false } // RETURNING gives the row it inserted
	}
	const { row, split } = found
	const fill = row.kind === 'dm' && row.altJid === null && !split ? candidates.find((c) => otherForm(c, row.jid)) : undefined
	if (fill === undefined) return { row, created: false, split }
	sql.run('UPDATE chats SET alt_jid = ?, updated_at = ? WHERE id = ?', fill, now, row.id)
	return { row: { ...row, altJid: fill, updatedAt: now }, created: false, split }
}

/** Writes only the columns that differ, so a repeat of the same update writes no rows. `lastMessageAt` only rises. */
export const updateChat = (sql: Sql, id: ChatId, patch: ChatPatch, now: number): ChatRow | null => {
	const current = getChat(sql, id)
	if (current === null) return null
	const set: string[] = []
	const args: SqlStorageValue[] = []
	const change = (column: string, value: SqlStorageValue) => {
		set.push(`${column} = ?`)
		args.push(value)
	}
	if (patch.name !== undefined && patch.name !== current.name) change('name', patch.name)
	if (patch.lastMessageAt !== undefined && patch.lastMessageAt > current.lastMessageAt) change('last_message_at', patch.lastMessageAt)
	if (patch.unreadCount !== undefined && patch.unreadCount !== current.unreadCount) change('unread_count', patch.unreadCount)
	if (patch.archived !== undefined && patch.archived !== current.archived) change('archived', patch.archived ? 1 : 0)
	if (patch.pinnedAt !== undefined && patch.pinnedAt !== current.pinnedAt) change('pinned_at', patch.pinnedAt)
	if (patch.mutedUntil !== undefined && patch.mutedUntil !== current.mutedUntil) change('muted_until', patch.mutedUntil)
	if (patch.groupMeta !== undefined && JSON.stringify(patch.groupMeta) !== JSON.stringify(current.groupMeta)) change('group_meta', patch.groupMeta === null ? null : JSON.stringify(patch.groupMeta))
	if (set.length === 0) return current
	sql.run(`UPDATE chats SET ${set.join(', ')}, updated_at = ? WHERE id = ?`, ...args, now, id)
	return getChat(sql, id)
}

export interface ChatListRequest {
	kind?: ChatKind
	after: ChatCursor | null
	limit: number
}

/** Newest activity first, then newest row, on `chats_recent`. */
export const listChats = (sql: Sql, { kind, after, limit }: ChatListRequest): Page<ChatRow> => {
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
	const rows = sql
		.all<ChatSqlRow>(`SELECT ${COLUMNS} FROM chats ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY last_message_at DESC, id DESC LIMIT ?`, ...args, limit + 1)
		.map(toChat)
	const items = rows.slice(0, limit)
	const last = items.at(-1)
	return { items, nextCursor: rows.length > limit && last ? chatCursor.encode({ lastMessageAt: last.lastMessageAt, id: last.id }) : null }
}
