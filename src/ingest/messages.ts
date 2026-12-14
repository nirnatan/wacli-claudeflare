import { getKeyAuthor, isRealMessage, jidNormalizedUser, proto, shouldIncrementChatUnread, updateMessageWithReaction, WAMessageStubType } from 'baileys'
import type { WAMessage, WAMessageKey, WAMessageUpdate } from 'baileys'
import type { MessageUserReceiptUpdate } from 'baileys'
import { deleteChatMessages, deleteMessages, editMessage, getMessageByKey, insertMessage, raiseMessageStatus, revokeMessage, setMessageReactions } from '../store/messages'
import { chatKindOf } from '../store/chats'
import { numberOf, waTimestampMs } from '../store/ids'
import type { ChatRow, EpochMs, MessageRow, MessageSource, MessageStatus, NewMessage } from '../store/types'
import { describeContent, encodeRaw, MEDIA_KINDS } from './content'
import type { Run } from './run'

const { Status } = proto.WebMessageInfo
const REVOKE = WAMessageStubType.REVOKE

const positive = (time: unknown): boolean => numberOf(time) > 0 // a Long's zero is an object, so it is truthy

/** The status a receipt brings: READ, or DELIVERY_ACK; null for a receipt that says neither. */
const statusOfReceipt = ({ readTimestamp, receiptTimestamp }: proto.IUserReceipt): MessageStatus | null => (positive(readTimestamp) ? Status.READ : positive(receiptTimestamp) ? Status.DELIVERY_ACK : null)

const highest = (...statuses: (MessageStatus | null | undefined)[]): MessageStatus | null =>
	statuses.reduce<MessageStatus | null>((top, status) => (status !== null && status !== undefined && (top === null || status > top) ? status : top), null)

const author = (reaction: proto.IReaction): string => getKeyAuthor(reaction.key)

/** The reactions to keep: those not removed (a removal arrives as an empty text), oldest first, so any order of arrival stores the same list. */
const kept = (reactions: readonly proto.IReaction[]): proto.IReaction[] =>
	reactions.filter((r) => r.text).sort((a, b) => numberOf(a.senderTimestampMs) - numberOf(b.senderTimestampMs) || author(a).localeCompare(author(b)))

/** Stores one message. Returns whether it was a new row. A message that is not a row by design (a protocol or reaction message, a status update) is skipped. */
export const storeMessage = (run: Run, message: WAMessage, source: MessageSource): boolean => {
	const { key } = message
	if (!key.id) throw new RangeError('a message has an id')
	const chat = isRealMessage(message) && !run.isStatus(key) ? run.ensure(run.chatJids(key)) : null
	if (chat === null) {
		run.skip()
		return false
	}
	const fromMe = Boolean(key.fromMe)
	const described = describeContent(message.message)
	const ts = waTimestampMs(message.messageTimestamp, run.now)
	const status = fromMe ? highest(message.status, ...(message.userReceipt ?? []).map(statusOfReceipt)) : message.status === Status.READ ? Status.READ : null // others' messages carry only READ
	const raw = run.options.raw ?? 'all'
	const row: NewMessage = {
		chatId: chat.id,
		waId: key.id,
		fromMe,
		senderJid: !fromMe && chatKindOf(chat.jid) === 'group' && key.participant ? jidNormalizedUser(key.participant) : null,
		ts,
		...described,
		status,
		source,
		raw: raw === 'all' || (raw === 'media' && MEDIA_KINDS.has(described.kind)) ? encodeRaw(message) : null,
	}
	const { inserted } = insertMessage(run.sql, row)
	if (!inserted) return false
	run.result.messagesStored++
	run.result.newestMessageAt = Math.max(run.result.newestMessageAt ?? 0, ts)
	run.touch(chat.id, ts)
	if (source === 'live' && shouldIncrementChatUnread(message) && status !== Status.READ) run.pending(chat.id).add++
	const reactions = kept(message.reactions ?? [])
	if (reactions.length > 0) setMessageReactions(run.sql, chat.id, key.id, reactions)
	return true
}

/** The stored chat a message key names, by the key's own JID, its alternate form, or a mapping. */
const targetChat = (run: Run, key: WAMessageKey): ChatRow | null => run.find(run.chatJids(key))

/** Applies a status to a stored message. Our own messages only rise; another's carries only READ, which means it was read on another of our devices and lowers the unread count once. */
const applyStatus = (run: Run, chat: ChatRow, stored: MessageRow, status: MessageStatus): void => {
	if (!stored.fromMe && status !== Status.READ) return run.skip()
	const raised = raiseMessageStatus(run.sql, chat.id, stored.waId, status)
	if (raised?.changed && !stored.fromMe) run.pending(chat.id).add--
}

export const updateMessage = (run: Run, { key, update }: WAMessageUpdate): void => {
	if (!key.id) throw new RangeError('an update names a message id')
	const { status, message } = update
	const revoked = update.messageStubType === REVOKE
	if (!revoked && !message?.editedMessage && (status === null || status === undefined)) return run.skip()
	const chat = targetChat(run, key)
	const stored = chat && getMessageByKey(run.sql, chat.id, key.id)
	if (!chat || !stored) return run.unmatched()
	if (revoked) revokeMessage(run.sql, chat.id, key.id, run.now as EpochMs)
	if (message?.editedMessage) editMessage(run.sql, chat.id, key.id, { text: describeContent(message.editedMessage.message).text, editedAt: waTimestampMs(update.messageTimestamp, run.now) })
	if (status !== null && status !== undefined) applyStatus(run, chat, stored, status)
}

export const receipt = (run: Run, { key, receipt: userReceipt }: MessageUserReceiptUpdate): void => {
	if (!key.id) throw new RangeError('a receipt names a message id')
	const status = statusOfReceipt(userReceipt)
	if (status === null) return run.skip()
	const chat = targetChat(run, key)
	const stored = chat && getMessageByKey(run.sql, chat.id, key.id)
	if (!chat || !stored) return run.unmatched()
	const ours = run.me.has(jidNormalizedUser(userReceipt.userJid ?? undefined)) // one of our own devices, not a member of the group
	if (stored.fromMe ? ours : !(ours && status === Status.READ)) return run.skip() // we read our own message, or someone else's receipt for a message that is not ours: nothing new
	applyStatus(run, chat, stored, status)
}

export const react = (run: Run, { key, reaction }: { key: WAMessageKey; reaction: proto.IReaction }): void => {
	if (!key.id) throw new RangeError('a reaction names a message id')
	const chat = targetChat(run, key)
	const stored = chat && getMessageByKey(run.sql, chat.id, key.id)
	if (!chat || !stored) return run.unmatched()
	const earlier = stored.reactions?.find((r) => author(r) === author(reaction))
	if (earlier && numberOf(earlier.senderTimestampMs) > numberOf(reaction.senderTimestampMs)) return run.skip() // history delivers out of order
	const holder = { reactions: stored.reactions ?? [] }
	updateMessageWithReaction(holder, { ...reaction }) // it sets the text of the reaction it is given
	const next = kept(holder.reactions)
	setMessageReactions(run.sql, chat.id, key.id, next.length > 0 ? next : null)
}

export const deleteKey = (run: Run, key: WAMessageKey): void => {
	if (!key.id) throw new RangeError('a delete names a message id')
	const chat = targetChat(run, key)
	if (chat === null) run.unmatched()
	else deleteMessages(run.sql, chat.id, [key.id])
}

/** `{ jid, all: true }`: every message of the chat; the chat row stays. */
export const deleteAll = (run: Run, jid: string): void => {
	const chat = run.find([jid, ...run.otherForm(jidNormalizedUser(jid))])
	if (chat === null) run.unmatched()
	else deleteChatMessages(run.sql, chat.id)
}
