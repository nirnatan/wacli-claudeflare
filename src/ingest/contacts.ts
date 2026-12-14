import { isLidUser, isPnUser } from 'baileys'
import type { Contact } from 'baileys'
import { normalizeJids, } from '../store/chats'
import { fillChatJids } from '../store/chats'
import { fillContactJids, upsertContact } from '../store/contacts'
import type { Run } from './run'

/** `contacts.upsert`, `contacts.update` and the contacts of a history set. Baileys sends one for every message with a push name; an unchanged one writes nothing. */
export const upsertContactItem = (run: Run, contact: Partial<Contact>): void => {
	const own = normalizeJids([contact.id, contact.lid, contact.phoneNumber]).filter((jid) => isLidUser(jid) || isPnUser(jid)) // a group, a newsletter or the status broadcast has no contact
	const jids = [...own, ...own.flatMap((jid) => run.otherForm(jid))] // the other form, when this call knows it, so a mapping that came first is not lost
	const names = { savedName: contact.name || undefined, pushName: contact.notify || undefined, verifiedName: contact.verifiedName || undefined }
	if (jids.length === 0 || !(names.savedName || names.pushName || names.verifiedName)) return run.skip()
	const { row, split } = upsertContact(run.sql, { jids, ...names }, run.now)
	if (split) run.splitContacts.add(row.id)
	const [lid, pn] = [jids.find((jid) => isLidUser(jid)), jids.find((jid) => isPnUser(jid))]
	if (lid && pn) run.map(lid, pn)
}

/** `lid-mapping.update` and the mappings of a history set: fills the other form on the chat and the contact that have either, and creates nothing. */
export const applyMapping = (run: Run, { lid, pn }: { lid: string; pn: string }): void => {
	if (!run.map(lid, pn)) return run.skip()
	const chat = fillChatJids(run.sql, { lid, pn }, run.now)
	if (chat?.split) run.splitChats.add(chat.row.id)
	const contact = fillContactJids(run.sql, { lid, pn }, run.now)
	if (contact?.split) run.splitContacts.add(contact.row.id)
}
