import { isLidUser, isPnUser } from 'baileys'
import { inList } from '../db/sql'
import type { Sql } from '../db/sql'
import { normalizeJids } from './chats'
import { contactCursor, pageSize, toPage } from './ids'
import { rowOfFirst, setClause } from './rows'
import type { ColumnChange } from './rows'
import type { ChatRow, ContactId, ContactInput, ContactRow, Filled, Page, Resolved } from './types'

const COLUMNS = 'id, lid, pn, saved_name AS savedName, push_name AS pushName, verified_name AS verifiedName, updated_at AS updatedAt'

interface ContactSqlRow {
	id: number
	lid: string | null
	pn: string | null
	savedName: string | null
	pushName: string | null
	verifiedName: string | null
	updatedAt: number
	[column: string]: SqlStorageValue
}

const toContact = (row: ContactSqlRow): ContactRow => ({ ...row, id: row.id as ContactId })

/** The JIDs in the caller's order, split by form. A new row takes the first of each form; a search matches every one, as `findChat` does. */
const formsOf = (jids: ContactInput['jids']) => {
	const ordered = normalizeJids(jids)
	const lids = ordered.filter((jid) => isLidUser(jid))
	const pns = ordered.filter((jid) => isPnUser(jid))
	return { ordered, lids, pns, lid: lids[0] ?? null, pn: pns[0] ?? null }
}

type Found = { row: ContactRow; split: boolean }

const matching = (sql: Sql, { lids, pns }: ReturnType<typeof formsOf>): ContactRow[] => {
	const byLid = inList('lid', lids)
	const byPn = inList('pn', pns)
	return sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts WHERE ${byLid.sql} OR ${byPn.sql}`, ...byLid.args, ...byPn.args).map(toContact)
}

const find = (sql: Sql, forms: ReturnType<typeof formsOf>): Found | null => {
	const rows = matching(sql, forms)
	const row = rowOfFirst(forms.ordered, rows, (r, jid) => r.lid === jid || r.pn === jid)
	return row ? { row, split: rows.length > 1 } : null
}

/** Every contact any of these JIDs belongs to, in no order, with one statement however many JIDs there are; names for a page of rows come from here. */
export const findContacts = (sql: Sql, jids: ContactInput['jids']): ContactRow[] => {
	const forms = formsOf(jids)
	return forms.lids.length + forms.pns.length === 0 ? [] : matching(sql, forms)
}

/** Every contact for a search by name, in one pass over the table. */
export const allContacts = (sql: Sql): ContactRow[] => sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts`).map(toContact)

export const getContact = (sql: Sql, id: ContactId): ContactRow | null => {
	const row = sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts WHERE id = ?`, id)[0]
	return row ? toContact(row) : null
}

/** The contact any of these JIDs belongs to. When they match two rows (`split`), the row of the first JID that matches wins; rows are never merged. */
export const findContact = (sql: Sql, jids: ContactInput['jids']): Found | null => find(sql, formsOf(jids))

/** The contact a one-to-one chat is with, found by the chat's `jid` first; the name of a DM comes from it. */
export const contactOfChat = (sql: Sql, chat: Pick<ChatRow, 'jid' | 'altJid' | 'kind'>): ContactRow | null =>
	chat.kind === 'dm' ? (findContact(sql, [chat.jid, chat.altJid])?.row ?? null) : null

/** Fills a missing JID form (never one the row has, and nothing on a split) and changes the names given; no change writes no row. */
const update = (sql: Sql, { row, split }: Found, forms: ReturnType<typeof formsOf>, names: readonly ColumnChange[], now: number): Filled<ContactRow> => {
	const fill = (stored: string | null, known: string | null) => (split ? undefined : (stored ?? known)) // a form the row has is kept
	const set = setClause([['lid', fill(row.lid, forms.lid), row.lid], ['pn', fill(row.pn, forms.pn), row.pn], ...names])
	if (set === null) return { row, changed: false, split }
	sql.run(`UPDATE contacts SET ${set.sql}, updated_at = ? WHERE id = ?`, ...set.args, now, row.id)
	return { row: getContact(sql, row.id) as ContactRow, changed: true, split } // the row was found above, in the same synchronous call; RETURNING read no fewer rows (measured)
}

/** Creates the contact, or fills and renames the one found. A name left out is not touched and a name given as null clears it. */
export const upsertContact = (sql: Sql, input: ContactInput, now: number): Resolved<ContactRow> => {
	const forms = formsOf(input.jids)
	if (forms.lid === null && forms.pn === null) throw new RangeError('a contact needs a LID or a phone-number JID')
	const found = find(sql, forms)
	if (found) {
		const names: ColumnChange[] = [
			['saved_name', input.savedName, found.row.savedName],
			['push_name', input.pushName, found.row.pushName],
			['verified_name', input.verifiedName, found.row.verifiedName],
		]
		const { row, split } = update(sql, found, forms, names, now)
		return { row, created: false, split }
	}
	const [row] = sql.all<ContactSqlRow>(
		`INSERT INTO contacts (lid, pn, saved_name, push_name, verified_name, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
		forms.lid,
		forms.pn,
		input.savedName ?? null,
		input.pushName ?? null,
		input.verifiedName ?? null,
		now,
	)
	return { row: toContact(row as ContactSqlRow), created: true, split: false } // RETURNING gives the row it inserted
}

/** For `lid-mapping.update`: fills the other form on the contact that has either, and never creates a row. Null when no contact has either form. */
export const fillContactJids = (sql: Sql, mapping: { lid: string; pn: string }, now: number): Filled<ContactRow> | null => {
	const forms = formsOf([mapping.lid, mapping.pn])
	const found = find(sql, forms)
	return found ? update(sql, found, forms, [], now) : null
}

export interface ContactListRequest {
	after: ContactId | null
	limit: number
}

/** Oldest stored first, by id. */
export const listContacts = (sql: Sql, { after, limit }: ContactListRequest): Page<ContactRow> => {
	const size = pageSize(limit)
	const rows = sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts WHERE id > ? ORDER BY id LIMIT ?`, after ?? 0, size + 1).map(toContact)
	return toPage(rows, size, (last) => contactCursor.encode(last.id))
}
