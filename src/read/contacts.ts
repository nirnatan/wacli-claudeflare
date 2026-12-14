import type { Sql } from '../db/sql'
import { listContacts } from '../store/contacts'
import type { ContactId, ContactRow } from '../store/types'
import { bestName } from './names'
import type { ContactView } from './types'

export const contactView = (row: ContactRow): ContactView => ({
	pn: row.pn,
	lid: row.lid,
	name: bestName(row),
	savedName: row.savedName,
	pushName: row.pushName,
	verifiedName: row.verifiedName,
})

/** Oldest stored first; a contact needs no lookup to name it. */
export function contactPage(sql: Sql, after: ContactId | null, limit: number): { items: ContactView[]; nextCursor: string | null } {
	const page = listContacts(sql, { after, limit })
	return { items: page.items.map(contactView), nextCursor: page.nextCursor }
}
