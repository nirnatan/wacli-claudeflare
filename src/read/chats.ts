import { jidEncode } from 'baileys'
import type { Sql } from '../db/sql'
import { findChats } from '../store/chats'
import { findContacts } from '../store/contacts'
import { chatKey } from '../store/ids'
import type { ChatName, ChatRow } from '../store/types'
import { storedOtherForm } from '../wa/auth-store'
import { contactView } from './contacts'
import { namesOf } from './names'
import { isoTimeOrNull } from './time'
import type { NameOf } from './names'
import type { ChatDetail, ChatView, ChatsLookupResult, GroupView } from './types'

/** A person's name is the contact's; a group's is its subject, from the chat or from the stored group details. */
export const chatNameOf = (row: ChatRow, names: NameOf): string | null =>
	row.kind === 'dm' ? (names(row.jid, row.altJid) ?? row.name) : (row.name ?? row.groupMeta?.subject ?? null)

/** The JIDs whose contacts name these chats; only a person's chat is named by a contact. */
export const chatJids = (rows: readonly ChatRow[]): string[] => rows.flatMap((row) => (row.kind === 'dm' ? [row.jid, row.altJid ?? ''] : []))

export const chatView = (row: ChatName, name: string | null): ChatView => ({
	id: chatKey(row.id),
	jid: row.jid,
	kind: row.kind,
	name,
	lastMessageAt: isoTimeOrNull(row.lastMessageAt || null), // 0 is the column's default for a chat with no message
	unreadCount: row.unreadCount,
	archived: row.archived,
	pinned: row.pinnedAt !== null,
})

/** A page of chats with their names resolved by one contact lookup. */
export function chatViews(sql: Sql, rows: readonly ChatRow[]): ChatView[] {
	const names = namesOf(sql, chatJids(rows))
	return rows.map((row) => chatView(row, chatNameOf(row, names)))
}

/** The members are named only when asked for: a group can have 1,024, and a name costs about 3 rows read and a line of the answer each. */
export function chatDetail(sql: Sql, row: ChatRow, withMembers: boolean): ChatDetail {
	const meta = row.groupMeta
	const members = withMembers ? (meta?.participants ?? []) : []
	const names = namesOf(sql, [...chatJids([row]), ...members.flatMap((p) => [p.jid, p.altJid])])
	const group: GroupView | null = meta && {
		description: meta.description,
		ownerJid: meta.owner,
		memberCount: meta.participants.length,
		...(withMembers ? { participants: members.map((p) => ({ jid: p.jid, altJid: p.altJid, name: names(p.jid, p.altJid), admin: p.admin })) } : {}),
	}
	return { ...chatView(row, chatNameOf(row, names)), altJid: row.altJid, group }
}

/**
 * The one-to-one chats held under a phone number, as digits with the country code: under its JID, or under its LID, which the mapping
 * Baileys keeps (one row read) or the contact for that number may know. The contact is every row either form finds, named as the chats are.
 */
export function lookupChats(sql: Sql, digits: string): ChatsLookupResult {
	const pn = jidEncode(digits, 's.whatsapp.net')
	const mapped = storedOtherForm(sql, pn)
	const contacts = findContacts(sql, [pn, mapped])
	const rows = findChats(sql, [pn, mapped, ...contacts.map((contact) => contact.lid)]).filter((row) => row.kind === 'dm')
	return { items: chatViews(sql, rows), contact: contacts.length === 0 ? null : contactView(contacts, rows[0]?.id ?? null) }
}
