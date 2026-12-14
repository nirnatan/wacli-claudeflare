import { jidNormalizedUser } from 'baileys'
import type { Sql } from '../db/sql'
import { findContacts } from '../store/contacts'
import type { ContactRow } from '../store/types'

type Named = Pick<ContactRow, 'savedName' | 'verifiedName' | 'pushName'>

/** What to call a person held as these contact rows: a name the owner saved on any of them, else a verified business name, else the name the person gave WhatsApp. */
export const bestName = (rows: readonly Named[]): string | null =>
	rows.find((row) => row.savedName)?.savedName || rows.find((row) => row.verifiedName)?.verifiedName || rows.find((row) => row.pushName)?.pushName || null

/** The name of the person these JIDs stand for; pass every form known (a chat's `jid` and `altJid`), because a person can be two contact rows. */
export type NameOf = (...jids: (string | null | undefined)[]) => string | null

/** A lookup over contact rows already read: a contact is found by either of its forms, so a chat held under a LID gets the name of a contact stored under the phone number. */
export function nameLookup(rows: readonly ContactRow[]): NameOf {
	const byForm = new Map<string, ContactRow>()
	for (const row of rows) for (const form of [row.lid, row.pn]) if (form !== null) byForm.set(form, row)
	return (...forms) => bestName(forms.flatMap((jid) => byForm.get(jidNormalizedUser(jid ?? '')) ?? []))
}

/** The names of everyone these JIDs stand for, read with one statement for the whole page, and a lookup over the answer. */
export const namesOf = (sql: Sql, jids: Iterable<string | null | undefined>): NameOf => nameLookup(findContacts(sql, [...jids]))
