import { jidNormalizedUser } from 'baileys'
import type { Sql } from '../db/sql'
import { findContacts } from '../store/contacts'
import type { ContactRow } from '../store/types'

/** What to call a contact: the name the owner saved, else the verified business name, else the name the person gave WhatsApp. */
export const bestName = ({ savedName, verifiedName, pushName }: Pick<ContactRow, 'savedName' | 'verifiedName' | 'pushName'>): string | null => savedName || verifiedName || pushName || null

export type NameOf = (jid: string | null | undefined) => string | null

/**
 * The names of everyone these JIDs stand for, read with one statement for the whole page, and a lookup over the answer. A contact is found
 * by either of its forms, and its name answers to both, so a chat held under a LID gets the name of a contact stored under the phone number.
 */
export function namesOf(sql: Sql, jids: Iterable<string | null | undefined>): NameOf {
	const names = new Map<string, string>()
	for (const row of findContacts(sql, [...jids])) {
		const name = bestName(row)
		if (name === null) continue
		for (const form of [row.lid, row.pn]) if (form !== null) names.set(form, name)
	}
	return (jid) => (jid ? (names.get(jidNormalizedUser(jid)) ?? null) : null)
}
