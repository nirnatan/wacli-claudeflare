import { getKeyAuthor, isJidStatusBroadcast, isRealMessage, jidNormalizedUser, proto, shouldIncrementChatUnread, updateMessageWithReaction, WAMessageStubType } from 'baileys'
import type { MessageUserReceiptUpdate, WAMessage, WAMessageKey, WAMessageUpdate } from 'baileys'
import { chatKindOf } from '../store/chats'
import { numberOf, waTimestampMs } from '../store/ids'
import { deleteChatMessages, deleteMessages, editMessage, getMessageByKey, insertMessage, raiseMessageStatus, revokeMessage, setMessageReactions } from '../store/messages'
import type { ChatRow, EpochMs, MessageRow, MessageSource, MessageStatus, NewMessage } from '../store/types'
import { describeContent, encodeRaw } from './content'
import type { Item, Outcome, Run } from './run'

const { Status } = proto.WebMessageInfo

const isRead = (status: MessageStatus | null | undefined): boolean => (status ?? 0) >= Status.READ // PLAYED is above READ: a voice note played was read

const positive = (time: unknown): boolean => numberOf(time) > 0 // a Long's zero is an object, so it is truthy

const statusOfReceipt = ({ playedTimestamp, readTimestamp, receiptTimestamp }: proto.IUserReceipt): MessageStatus | null =>
	positive(playedTimestamp) ? Status.PLAYED : positive(readTimestamp) ? Status.READ : positive(receiptTimestamp) ? Status.DELIVERY_ACK : null

const highest = (...statuses: (MessageStatus | null | undefined)[]): MessageStatus | null =>
	statuses.reduce<MessageStatus | null>((top, status) => (status !== null && status !== undefined && (top === null || status > top) ? status : top), null)

const author = (reaction: proto.IReaction): string => getKeyAuthor(reaction.key)

/** The reactions to keep: those not removed (a removal arrives as an empty text), oldest first, so any order of arrival stores the same list. */
const kept = (reactions: readonly proto.IReaction[]): proto.IReaction[] =>
	reactions.filter((r) => r.text).sort((a, b) => numberOf(a.senderTimestampMs) - numberOf(b.senderTimestampMs) || author(a).localeCompare(author(b)))

/** The message's own time. The buffer gives a message the time of a receipt or an edit merged into it, so the time noted when it was emitted wins. */
const sentAt = (run: Run, message: WAMessage): EpochMs => waTimestampMs(run.options.emitted.get(message?.key?.id ?? '')?.sentAt || message?.messageTimestamp, run.options.receivedAt) // `?.`: a malformed history entry must reach its own item, which counts it

/** The newest edit's time. The buffer gives an edit the time of a receipt merged after it, so the edit times noted when emitted win. */
const editedAt = (item: Item, id: string, merged: WAMessage['messageTimestamp']): EpochMs => waTimestampMs(item.run.options.emitted.get(id)?.editedAt || merged, item.now)

/** The highest status emitted for a message. The buffer keeps the last status merged, so READ then DELIVERY_ACK in one flush would read DELIVERY_ACK. */
const statusOf = (item: Item, id: string, merged: MessageStatus | null | undefined): MessageStatus | null => highest(merged, item.run.options.emitted.get(id)?.status)

const isOurs = (item: Item, receipt: proto.IUserReceipt): boolean => item.run.me.has(jidNormalizedUser(receipt.userJid ?? undefined)) // one of our own devices, not a member of the group

const idOf = (key: WAMessageKey): string => {
	if (!key.id) throw new RangeError('a message key has an id')
	return key.id
}

/** Stores one message. A message that is not a row by design (a protocol or reaction message, a status update) is skipped. */
export const storeMessage = (item: Item, message: WAMessage, source: MessageSource): Outcome => {
	const { key } = message
	const id = idOf(key)
	if (!isRealMessage(message) || isJidStatusBroadcast(key.remoteJid ?? '')) return 'skipped'
	const chat = item.ensure(item.run.chatJids(key))
	const fromMe = Boolean(key.fromMe)
	const described = describeContent(message.message)
	const ts = sentAt(item.run, message)
	const top = statusOf(item, id, message.status)
	const receipts = (message.userReceipt ?? []).filter((r) => !isOurs(item, r)) // our own devices' receipts say nothing about a message we sent
	const status = fromMe ? highest(top, ...receipts.map(statusOfReceipt)) : isRead(top) ? Status.READ : null // others' messages carry only READ
	const row: NewMessage = {
		chatId: chat.id,
		waId: id,
		fromMe,
		senderJid: !fromMe && chatKindOf(chat.jid) === 'group' && key.participant ? jidNormalizedUser(key.participant) : null,
		ts,
		...described,
		status,
		editedAt: message.message?.editedMessage ? editedAt(item, id, message.messageTimestamp) : null, // an edit the buffer merged into its message
		source,
		raw: encodeRaw(message),
	}
	if (!insertMessage(item.sql, row).inserted) return 'done'
	const reactions = kept(message.reactions ?? [])
	if (reactions.length > 0) setMessageReactions(item.sql, chat.id, id, reactions)
	item.storedAt = ts
	item.touch(chat, ts)
	if (source === 'live' && shouldIncrementChatUnread(message) && status !== Status.READ) item.change(chat, (p) => p.add++)
	return 'stored'
}

/** The stored message a key names, found by the key's own JID, its alternate form, or a mapping; null when either is not stored. */
const target = (item: Item, key: WAMessageKey): { chat: ChatRow; stored: MessageRow } | null => {
	const id = idOf(key)
	const chat = item.find(item.run.chatJids(key))
	const stored = chat && getMessageByKey(item.sql, chat.id, id)
	return chat && stored ? { chat, stored } : null
}

/** Applies a status to a stored message. Our own messages only rise; another's carries only READ, which means it was read on another of our devices and lowers the unread count once. */
const applyStatus = (item: Item, { chat, stored }: { chat: ChatRow; stored: MessageRow }, status: MessageStatus): Outcome => {
	if (!stored.fromMe && !isRead(status)) return 'skipped'
	const raised = raiseMessageStatus(item.sql, chat.id, stored.waId, stored.fromMe ? status : Status.READ)
	if (raised?.changed && !stored.fromMe) item.change(chat, (p) => p.add--)
	return 'done'
}

export const updateMessage = (item: Item, { key, update }: WAMessageUpdate): Outcome => {
	const { message } = update
	const status = update.status === null || update.status === undefined ? null : statusOf(item, idOf(key), update.status)
	const revoked = update.messageStubType === WAMessageStubType.REVOKE
	if (!revoked && !message?.editedMessage && status === null) return 'skipped'
	const found = target(item, key)
	if (!found) return 'unmatched'
	const { chat, stored } = found
	if (revoked) revokeMessage(item.sql, chat.id, stored.waId, item.now as EpochMs)
	if (message?.editedMessage) editMessage(item.sql, chat.id, stored.waId, { text: describeContent(message.editedMessage.message).text, editedAt: editedAt(item, stored.waId, update.messageTimestamp) })
	return status === null ? 'done' : applyStatus(item, found, status)
}

export const receipt = (item: Item, { key, receipt: userReceipt }: MessageUserReceiptUpdate): Outcome => {
	idOf(key) // a receipt with no message id is malformed, whatever it says
	const status = statusOfReceipt(userReceipt)
	if (status === null) return 'skipped'
	const found = target(item, key)
	if (!found) return 'unmatched'
	const ours = isOurs(item, userReceipt)
	if (found.stored.fromMe ? ours : !(ours && isRead(status))) return 'skipped' // we read our own message, or someone else's receipt for a message that is not ours: nothing new
	return applyStatus(item, found, status)
}

export const react = (item: Item, { key, reaction }: { key: WAMessageKey; reaction: proto.IReaction }): Outcome => {
	const found = target(item, key)
	if (!found) return 'unmatched'
	const { chat, stored } = found
	const earlier = stored.reactions?.find((r) => author(r) === author(reaction))
	if (earlier && numberOf(earlier.senderTimestampMs) > numberOf(reaction.senderTimestampMs)) return 'skipped' // history delivers out of order
	const holder = { reactions: stored.reactions ?? [] }
	updateMessageWithReaction(holder, { ...reaction }) // it sets the text of the reaction it is given
	const next = kept(holder.reactions)
	setMessageReactions(item.sql, chat.id, stored.waId, next.length > 0 ? next : null)
	return 'done'
}

/** A key of `messages.delete`: that message. A JID, from `{ jid, all: true }`: every message of the chat, and the chat row stays. */
export const deleteMessage = (item: Item, deleted: WAMessageKey | string): Outcome => {
	const whole = typeof deleted === 'string'
	const chat = item.find(whole ? [deleted, ...item.run.otherForm(jidNormalizedUser(deleted))] : item.run.chatJids(deleted))
	if (chat === null) return 'unmatched'
	if (whole) deleteChatMessages(item.sql, chat.id)
	else deleteMessages(item.sql, chat.id, [idOf(deleted)])
	return 'done'
}

/**
 * The messages of a history set. One whose key also came live in this connection is stored as live, outside the cap and the budget stop: the
 * buffer moves a live message into a pending history set with the same key (`Utils/event-buffer.js` about 414), and WhatsApp sends it once. The
 * rest are written newest first while `historyStop` allows, and counted in `historySkipped` after it.
 */
export const storeHistory = (run: Run, messages: Iterable<WAMessage>): void => {
	const all = [...messages]
	const live = new Set(all.filter((m) => run.options.emitted.get(m?.key?.id ?? '')?.live))
	const old = all.filter((m) => !live.has(m)).sort((a, b) => sentAt(run, b) - sentAt(run, a))
	for (const message of live) run.item((item) => storeMessage(item, message, 'live'))
	for (const message of old) {
		if (run.historyStop() === null) run.item((item) => storeMessage(item, message, 'history'), true)
		else run.skipHistory()
	}
}
