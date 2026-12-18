import { proto } from 'baileys'
import type { Sql } from '../db/sql'
import { sentByService } from '../send-policy'
import { findChat } from '../store/chats'
import { getMessageByKey, getMessageRaw } from '../store/messages'

/**
 * Baileys' `getMessage`: a recipient that could not decrypt a message we sent asks for it again, and Baileys answers from this. Only a message this
 * service sent is returned (its id is in the send log, which keeps a day), and only while sending is on (read at each call, so the owner's switch applies to an open socket): a stored message the owner sent from the phone,
 * or any message in read-only mode, is never put back on the wire by a peer's retry request. `raw` is the encoded message, kept for every message.
 */
export const storedMessage = (sql: Sql, sends: () => boolean) => (key: proto.IMessageKey): Promise<proto.IMessage | undefined> => {
	if (!sends() || !key.fromMe || !key.remoteJid || !key.id || !sentByService(sql, key.id, Date.now())) return Promise.resolve(undefined)
	const chat = findChat(sql, [key.remoteJid])?.row
	const row = chat ? getMessageByKey(sql, chat.id, key.id) : null
	const raw = row?.fromMe ? getMessageRaw(sql, row.id) : null
	return Promise.resolve(raw ? (proto.WebMessageInfo.decode(raw).message ?? undefined) : undefined)
}
