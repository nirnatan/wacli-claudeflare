import type { Sql } from '../db/sql'
import { findChats } from '../store/chats'
import { listContacts } from '../store/contacts'
import { chatKey } from '../store/ids'
import type { ChatId, ChatRow, ContactId, ContactRow } from '../store/types'
import { bestName } from './names'
import type { ContactView } from './types'

/** A person held as these contact rows, one or the two of a split: each form from the row that has it, the name across all of them, and the chat if there is one. */
export const contactView = (rows: readonly ContactRow[], chat: ChatId | null): ContactView => ({
	pn: rows.find((row) => row.pn)?.pn ?? null,
	lid: rows.find((row) => row.lid)?.lid ?? null,
	name: bestName(rows),
	chat: chat === null ? null : chatKey(chat),
})

/** A lookup of the one-to-one chat a contact holds, under either of its forms; of two (a split), the one earlier in the list, so give the chats newest first. */
export function chatLookup(chatsNewestFirst: readonly ChatRow[]): (contact: ContactRow) => ChatId | null {
	const byForm = new Map<string, number>() // a form to the position of the first chat that holds it
	chatsNewestFirst.forEach((chat, position) => {
		if (chat.kind === 'dm') for (const form of [chat.jid, chat.altJid]) if (form !== null && !byForm.has(form)) byForm.set(form, position)
	})
	return (contact) => {
		const position = Math.min(...[contact.lid, contact.pn].flatMap((form) => (form === null ? [] : (byForm.get(form) ?? []))))
		return chatsNewestFirst[position]?.id ?? null // Infinity, when the contact holds none
	}
}

/** Oldest stored first; the chats of the whole page come from one statement. */
export function contactPage(sql: Sql, after: ContactId | null, limit: number): { items: ContactView[]; nextCursor: string | null } {
	const page = listContacts(sql, { after, limit })
	const chatOf = chatLookup(findChats(sql, page.items.flatMap((row) => [row.lid, row.pn])))
	return { items: page.items.map((row) => contactView([row], chatOf(row))), nextCursor: page.nextCursor }
}
