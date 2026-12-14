import { isLidUser, isPnUser, jidNormalizedUser } from 'baileys'
import { inList } from '../db/sql'
import type { Sql } from '../db/sql'
import { contactCursor } from './ids'
import type { ChatRow, ContactId, ContactInput, ContactRow, Page, Resolved } from './types'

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

/** The JID as the `lid` column holds it, or null when it is not a LID. */
const asLid = (jid: string | null | undefined): string | null => {
	const normalized = jidNormalizedUser(jid ?? undefined)
	return isLidUser(normalized) ? normalized : null
}

/** The JID as the `pn` column holds it, or null when it is not a phone-number JID. */
const asPn = (jid: string | null | undefined): string | null => {
	const normalized = jidNormalizedUser(jid ?? undefined)
	return isPnUser(normalized) ? normalized : null
}

export const getContact = (sql: Sql, id: ContactId): ContactRow | null => {
	const row = sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts WHERE id = ?`, id)[0]
	return row ? toContact(row) : null
}

/** The contact either JID form belongs to; two rows (`split`) are never merged, and the one matching the phone number comes first. */
export const findContact = (sql: Sql, forms: { lid?: string | null; pn?: string | null }): { row: ContactRow; split: boolean } | null => {
	const lid = asLid(forms.lid)
	const pn = asPn(forms.pn)
	const byLid = inList('lid', lid === null ? [] : [lid])
	const byPn = inList('pn', pn === null ? [] : [pn])
	const rows = sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts WHERE ${byLid.sql} OR ${byPn.sql} ORDER BY id`, ...byLid.args, ...byPn.args).map(toContact)
	const row = rows.find((r) => r.pn === pn) ?? rows[0]
	return row ? { row, split: rows.length > 1 } : null
}

/** The contact a one-to-one chat is with, found by whichever of its JID forms the contact has; the name of a DM comes from it. */
export const contactOfChat = (sql: Sql, chat: Pick<ChatRow, 'jid' | 'altJid' | 'kind'>): ContactRow | null => {
	if (chat.kind !== 'dm') return null
	const jids = [chat.jid, chat.altJid]
	return findContact(sql, { lid: jids.find((jid) => asLid(jid)), pn: jids.find((jid) => asPn(jid)) })?.row ?? null
}

/**
 * Creates the contact, or fills what the one found lacks. A name left out is not touched and a name given as null clears it. A LID or
 * phone number the found row already has is never replaced, and nothing is filled when the two forms match two rows. A repeat writes no rows.
 */
export const upsertContact = (sql: Sql, input: ContactInput, now: number): Resolved<ContactRow> => {
	const lid = asLid(input.lid)
	const pn = asPn(input.pn)
	if (lid === null && pn === null) throw new RangeError('a contact needs a LID or a phone-number JID')
	const found = findContact(sql, { lid, pn })
	if (!found) {
		const [row] = sql.all<ContactSqlRow>(
			`INSERT INTO contacts (lid, pn, saved_name, push_name, verified_name, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
			lid,
			pn,
			input.savedName ?? null,
			input.pushName ?? null,
			input.verifiedName ?? null,
			now,
		)
		return { row: toContact(row as ContactSqlRow), created: true, split: false } // RETURNING gives the row it inserted
	}
	const { row, split } = found
	const set: string[] = []
	const args: SqlStorageValue[] = []
	const change = (column: string, value: SqlStorageValue) => {
		set.push(`${column} = ?`)
		args.push(value)
	}
	if (!split && row.lid === null && lid !== null) change('lid', lid)
	if (!split && row.pn === null && pn !== null) change('pn', pn)
	if (input.savedName !== undefined && input.savedName !== row.savedName) change('saved_name', input.savedName)
	if (input.pushName !== undefined && input.pushName !== row.pushName) change('push_name', input.pushName)
	if (input.verifiedName !== undefined && input.verifiedName !== row.verifiedName) change('verified_name', input.verifiedName)
	if (set.length === 0) return { row, created: false, split }
	sql.run(`UPDATE contacts SET ${set.join(', ')}, updated_at = ? WHERE id = ?`, ...args, now, row.id)
	return { row: getContact(sql, row.id) as ContactRow, created: false, split } // the row was just updated
}

export interface ContactListRequest {
	after: ContactId | null
	limit: number
}

/** Oldest stored first, by id. */
export const listContacts = (sql: Sql, { after, limit }: ContactListRequest): Page<ContactRow> => {
	const rows = sql.all<ContactSqlRow>(`SELECT ${COLUMNS} FROM contacts WHERE id > ? ORDER BY id LIMIT ?`, after ?? 0, limit + 1).map(toContact)
	const items = rows.slice(0, limit)
	const last = items.at(-1)
	return { items, nextCursor: rows.length > limit && last ? contactCursor.encode(last.id) : null }
}
