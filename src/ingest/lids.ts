import { getChatId, isLidUser, jidNormalizedUser } from 'baileys'
import type { WAMessageKey } from 'baileys'
import type { IngestEvents } from './types'

/** The JID a key's chat is stored under, or null for a key that has none: a malformed key is the item guard's to count. */
const chatOf = (key: WAMessageKey | undefined): string | null => {
	try {
		return key ? jidNormalizedUser(getChatId(key)) : null
	} catch {
		return null
	}
}

/** Every LID this map names a chat by, so the sync can ask Baileys for its phone number before the transaction opens. */
export const lidsNeeded = (events: IngestEvents): string[] => {
	const history = events['messaging-history.set']
	const keys = [
		...(events['messages.upsert']?.messages ?? []).map((m) => m.key),
		...(history?.messages ?? []).map((m) => m.key),
		...(events['messages.update'] ?? []).map((u) => u.key),
		...(events['messages.reaction'] ?? []).map((r) => r.key),
		...(events['message-receipt.update'] ?? []).map((r) => r.key),
		...((events['messages.delete'] && 'keys' in events['messages.delete'] ? events['messages.delete'].keys : [])),
	]
	const direct = [
		...(history?.chats ?? []).flatMap((c) => [c.id, c.lidJid]),
		...(events['chats.upsert'] ?? []).flatMap((c) => [c.id, c.lidJid]),
		...(events['chats.update'] ?? []).flatMap((c) => [c.id, c.lidJid]),
		...(events['chats.delete'] ?? []),
		...(events['messages.delete'] && 'jid' in events['messages.delete'] ? [events['messages.delete'].jid] : []),
	]
	const lids = [...keys.map(chatOf), ...direct.map((jid) => (jid ? jidNormalizedUser(jid) : null))].filter((jid): jid is string => jid !== null && Boolean(isLidUser(jid)))
	return [...new Set(lids)]
}

/** The phone-number JID of each LID the map names, through a lookup such as `signalRepository.lidMapping.getPNForLID` (it returns a device suffix; `ingest` takes it off). A lookup that fails or knows nothing leaves that LID out. */
export const resolveLids = async (events: IngestEvents, lookup: (lid: string) => Promise<string | null | undefined>): Promise<Map<string, string>> => {
	const found = new Map<string, string>()
	for (const lid of lidsNeeded(events)) {
		const pn = await lookup(lid).catch(() => null)
		if (pn) found.set(lid, pn)
	}
	return found
}
