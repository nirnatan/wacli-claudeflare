import type { Sql } from '../db/sql'
import { listContacts } from '../store/contacts'
import type { ContactId, ContactRow } from '../store/types'
import { bestName } from './names'
import type { ContactView } from './types'

/** A person held as these contact rows, one or the two of a split: each form from the row that has it, and the name across all of them. */
export const contactView = (rows: readonly ContactRow[]): ContactView => ({
	pn: rows.find((row) => row.pn)?.pn ?? null,
	lid: rows.find((row) => row.lid)?.lid ?? null,
	name: bestName(rows),
})

/** Oldest stored first; a contact needs no lookup to name it. */
export function contactPage(sql: Sql, after: ContactId | null, limit: number): { items: ContactView[]; nextCursor: string | null } {
	const page = listContacts(sql, { after, limit })
	return { items: page.items.map((row) => contactView([row])), nextCursor: page.nextCursor }
}
