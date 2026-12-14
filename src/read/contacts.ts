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

/** The one-to-one chat a contact holds under either of its forms; of two (a split), the first in the list, so give the chats newest first. */
const chatOf = (chatsNewestFirst: readonly ChatRow[], { lid, pn }: ContactRow): ChatId | null =>
	chatsNewestFirst.find((chat) => chat.kind === 'dm' && [chat.jid, chat.altJid].some((form) => form !== null && (form === lid || form === pn)))?.id ?? null

/** Oldest stored first; the chats of the whole page come from one statement. */
export function contactPage(sql: Sql, after: ContactId | null, limit: number): { items: ContactView[]; nextCursor: string | null } {
	const page = listContacts(sql, { after, limit })
	const chats = findChats(sql, page.items.flatMap((row) => [row.lid, row.pn]))
	return { items: page.items.map((row) => contactView([row], chatOf(chats, row))), nextCursor: page.nextCursor }
}
