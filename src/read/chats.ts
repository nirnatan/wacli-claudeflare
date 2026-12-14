import { jidEncode } from 'baileys'
import type { Sql } from '../db/sql'
import { allChats, findChats } from '../store/chats'
import { allContacts, findContacts } from '../store/contacts'
import { chatKey } from '../store/ids'
import type { ChatRow, ContactRow } from '../store/types'
import { storedOtherForm } from '../wa/auth-store'
import { chatLookup, contactView } from './contacts'
import { nameLookup, namesOf } from './names'
import { isoTimeOrNull } from './time'
import { wordsIn } from './words'
import type { NameOf } from './names'
import type { ChatDetail, ChatView, ChatsLookupResult, GroupView } from './types'

/** A person's name is the contact's; a group's is its subject, from the chat or from the stored group details. */
export const chatNameOf = (row: ChatRow, names: NameOf): string | null =>
	row.kind === 'dm' ? (names(row.jid, row.altJid) ?? row.name) : (row.name ?? row.groupMeta?.subject ?? null)

/** The JIDs whose contacts name these chats; only a person's chat is named by a contact. */
export const chatJids = (rows: readonly ChatRow[]): string[] => rows.flatMap((row) => (row.kind === 'dm' ? [row.jid, row.altJid ?? ''] : []))

export const chatView = (row: ChatRow, names: NameOf): ChatView => ({
	id: chatKey(row.id),
	jid: row.jid,
	kind: row.kind,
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
		participants: meta.participants.map((p) => ({ jid: p.jid, altJid: p.altJid, name: names(p.jid, p.altJid), admin: p.admin })),
	}
	return { ...chatView(row, names), altJid: row.altJid, group }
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
	const items = chatViews(sql, rows)
	return { items, contact: contacts.length === 0 ? null : contactView(contacts, rows[0]?.id ?? null), contacts: [] }
}

/** The most words of a name searched for; the rest are not read. */
export const MAX_NAME_WORDS = 8

/** Whether every word given starts a word of one of the names: `dan` finds `Dana Levi` and `levi dana`, and `ann` does not find `Joanne`. */
const matches = (words: readonly string[], names: readonly (string | null)[]): boolean =>
	names.some((name) => {
		const have = name === null ? [] : wordsIn(name)
		return words.every((word) => have.some((candidate) => candidate.startsWith(word)))
	})

const namesOfContact = ({ savedName, verifiedName, pushName }: ContactRow): (string | null)[] => [savedName, verifiedName, pushName]

/**
 * The chats and the people whose name has every word of `name` at the start of one of its words, case and accents ignored. A chat matches by its own name
 * (a group's subject) or by any name of the contacts held under its JIDs; a contact by any of its three names. A person who holds a chat is one entry,
 * built from every contact row of that chat, so a split person is one; one with no chat comes after, by contact. It reads every chat and every contact
 * once and nothing else: about the number of both, whatever matches.
 */
export function findByName(sql: Sql, name: string, limit: number): ChatsLookupResult {
	const words = wordsIn(name).slice(0, MAX_NAME_WORDS)
	if (words.length === 0) return { items: [], contact: null, contacts: [] }
	const contacts = allContacts(sql)
	const chats = allChats(sql).sort((a, b) => b.lastMessageAt - a.lastMessageAt || b.id - a.id)
	const holder = new Map<string, ContactRow>() // a contact by either of its forms
	for (const contact of contacts) for (const form of [contact.lid, contact.pn]) if (form !== null) holder.set(form, contact)
	const heldBy = (chat: ChatRow): ContactRow[] => (chat.kind === 'dm' ? [...new Set([chat.jid, chat.altJid].flatMap((form) => (form === null ? [] : (holder.get(form) ?? []))))] : [])
	const chatOf = chatLookup(chats)
	const matched = contacts.filter((contact) => matches(words, namesOfContact(contact)))
	const holding = new Set(matched.flatMap((contact) => chatOf(contact) ?? []))
	const people = [
		...chats.filter((chat) => holding.has(chat.id)).map((chat) => contactView(heldBy(chat), chat.id)),
		...matched.filter((contact) => chatOf(contact) === null).map((contact) => contactView([contact], null)),
	]
	const names = nameLookup(contacts)
	return {
		items: chats.filter((chat) => matches(words, [chat.name, ...heldBy(chat).flatMap(namesOfContact)])).slice(0, limit).map((chat) => chatView(chat, names)),
		contact: null,
		contacts: people.slice(0, limit),
	}
}
