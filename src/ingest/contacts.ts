import { isLidUser, isPnUser } from 'baileys'
import type { Contact } from 'baileys'
import { fillChatJids, normalizeJids } from '../store/chats'
import { fillContactJids, upsertContact } from '../store/contacts'
import type { Item, Outcome } from './run'

/** `contacts.upsert`, `contacts.update` and the contacts of a history set. Baileys sends one for every message with a push name; an unchanged one writes nothing. */
export const upsertContactItem = (item: Item, contact: Partial<Contact>): Outcome => {
	const own = normalizeJids([contact.id, contact.lid, contact.phoneNumber]).filter((jid) => isLidUser(jid) || isPnUser(jid)) // a group, a newsletter or the status broadcast has no contact
	const jids = [...own, ...own.flatMap((jid) => item.run.otherForm(jid))] // the other form, when known, so a mapping that came first is not lost
	const names = { savedName: contact.name || undefined, pushName: contact.notify || undefined, verifiedName: contact.verifiedName || undefined }
	if (jids.length === 0 || !(names.savedName || names.pushName || names.verifiedName)) return 'skipped'
	const { row, split } = upsertContact(item.sql, { jids, ...names }, item.now)
	if (split) item.splitContacts.add(row.id)
	const [lid, pn] = [jids.find((jid) => isLidUser(jid)), jids.find((jid) => isPnUser(jid))]
	if (lid && pn) item.run.learn(lid, pn)
	return 'done'
}

/** `lid-mapping.update` and the mappings of a history set: fills the other form on the chat and the contact that have either, and creates nothing. */
export const applyMapping = (item: Item, { lid, pn }: { lid: string; pn: string }): Outcome => {
	if (!item.run.learn(lid, pn)) return 'skipped'
	const chat = fillChatJids(item.sql, { lid, pn }, item.now)
	if (chat?.split) item.splitChats.add(chat.row.id)
	const contact = fillContactJids(item.sql, { lid, pn }, item.now)
	if (contact?.split) item.splitContacts.add(contact.row.id)
	return 'done'
}
