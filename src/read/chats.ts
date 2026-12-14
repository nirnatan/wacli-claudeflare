import { jidEncode } from 'baileys'
import type { Sql } from '../db/sql'
import { findChats } from '../store/chats'
import { findContact } from '../store/contacts'
import { chatKey } from '../store/ids'
import type { ChatRow } from '../store/types'
import { contactView } from './contacts'
import { namesOf } from './names'
import { isoTimeOrNull } from './time'
import type { NameOf } from './names'
import type { ChatDetail, ChatView, ChatsLookupResult, GroupView } from './types'

/** A person's name is the contact's; a group's is its subject, from the chat or from the stored group details. */
export const chatNameOf = (row: ChatRow, names: NameOf): string | null =>
	row.kind === 'dm' ? (names(row.jid) ?? names(row.altJid) ?? row.name) : (row.name ?? row.groupMeta?.subject ?? null)

/** The JIDs whose contacts name these chats; only a person's chat is named by a contact. */
export const chatJids = (rows: readonly ChatRow[]): string[] => rows.flatMap((row) => (row.kind === 'dm' ? [row.jid, row.altJid ?? ''] : []))

export const chatView = (row: ChatRow, names: NameOf): ChatView => ({
	id: chatKey(row.id),
	jid: row.jid,
	altJid: row.altJid,
	kind: row.kind,
	isGroup: row.kind === 'group',
	name: chatNameOf(row, names),
	lastMessageAt: isoTimeOrNull(row.lastMessageAt || null), // 0 is the column's default for a chat with no message
	unreadCount: row.unreadCount,
	archived: row.archived,
	pinned: row.pinnedAt !== null,
})

/** A page of chats with their names resolved by one contact lookup. */
export function chatViews(sql: Sql, rows: readonly ChatRow[]): ChatView[] {
	const names = namesOf(sql, chatJids(rows))
	return rows.map((row) => chatView(row, names))
}

export function chatDetail(sql: Sql, row: ChatRow): ChatDetail {
	const meta = row.groupMeta
	const names = namesOf(sql, [...chatJids([row]), ...(meta?.participants.flatMap((p) => [p.jid, p.altJid]) ?? [])])
	const group: GroupView | null = meta && {
		description: meta.description,
		ownerJid: meta.owner,
		participants: meta.participants.map((p) => ({ jid: p.jid, altJid: p.altJid, name: names(p.jid) ?? names(p.altJid), admin: p.admin })),
	}
	return { ...chatView(row, names), group }
}

/** The one-to-one chats held under a phone number, as digits with the country code: under its JID, or under the LID the contact for that number has. */
export function lookupChats(sql: Sql, digits: string): Pick<ChatsLookupResult, 'items' | 'contact'> {
	const pn = jidEncode(digits, 's.whatsapp.net')
	const contact = findContact(sql, [pn])?.row ?? null
	const rows = findChats(sql, [pn, contact?.lid]).filter((row) => row.kind === 'dm')
	return { items: chatViews(sql, rows), contact: contact && contactView(contact) }
}
