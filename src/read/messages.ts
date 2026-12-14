import { jidNormalizedUser } from 'baileys'
import type { proto } from 'baileys'
import type { Sql } from '../db/sql'
import { getChats } from '../store/chats'
import { chatKey, messageKey } from '../store/ids'
import { getMessagesByWaIds, listMessages } from '../store/messages'
import { queryWords, searchMessages } from '../store/search'
import type { SearchRequest } from '../store/search'
import type { ChatId, ChatRow, MessageId, MessageRow } from '../store/types'
import { chatJids, chatNameOf, chatView } from './chats'
import { namesOf } from './names'
import type { NameOf } from './names'
import type { ChatView, MediaView, MessageInChat, MessageView, Person, QuotedView, ReactionView, SearchHit } from './types'

export const QUOTE_LENGTH = 300 // characters of a quoted message's text
export const EXCERPT_LENGTH = 300 // characters of a search hit's text; a longer text is cut around the first word found
const EXCERPT_LEAD = 80 // characters kept before that word

const isHighSurrogate = (text: string, at: number): boolean => {
	const unit = text.charCodeAt(at)
	return unit >= 0xd800 && unit <= 0xdbff
}

/** `text.slice(start, end)` that does not leave half a surrogate pair at either end. */
const cut = (text: string, start: number, end: number): string => {
	const from = start > 0 && isHighSurrogate(text, start - 1) ? start - 1 : start
	const to = end < text.length && isHighSurrogate(text, end - 1) ? end - 1 : end
	return text.slice(from, to)
}

export const clip = (text: string, length: number): string => (text.length <= length ? text : `${cut(text, 0, length)}…`)

/** A text of at most `EXCERPT_LENGTH` characters whole; a longer one cut to that length, starting just before the first of the words it holds, and marked with an ellipsis at each cut end. */
export function excerptOf(text: string, words: readonly string[]): { text: string; isExcerpt: boolean } {
	if (text.length <= EXCERPT_LENGTH) return { text, isExcerpt: false }
	const lower = text.toLowerCase()
	const found = lower.length === text.length ? words.flatMap((word) => lower.indexOf(word.toLowerCase())).filter((at) => at >= 0) : [] // indices only line up when lowercasing kept the length
	const start = found.length === 0 ? 0 : Math.max(Math.min(...found) - EXCERPT_LEAD, 0)
	const end = Math.min(start + EXCERPT_LENGTH, text.length)
	return { text: `${start > 0 ? '…' : ''}${cut(text, start, end)}${end < text.length ? '…' : ''}`, isExcerpt: true }
}

/** The tokens of the query as FTS5 sees them, without punctuation, for finding the match in a text. */
export const wordsOf = (query: string): string[] => queryWords(query).flatMap((word) => [...word.matchAll(/[\p{L}\p{N}]+/gu)].map(([token]) => token))

const me = (): Person => ({ jid: null, name: null, me: true })

const quoteKey = (chatId: number, waId: string): string => `${chatId}:${waId}`

interface Resolution {
	chats: ReadonlyMap<ChatId, ChatRow>
	names: NameOf
}

/** Who sent it. A group's message names its sender; in any other chat the other side is the chat itself. */
function personOf(row: Pick<MessageRow, 'fromMe' | 'senderJid' | 'chatId'>, { chats, names }: Resolution): Person {
	if (row.fromMe) return me()
	if (row.senderJid !== null) return { jid: row.senderJid, name: names(row.senderJid), me: false }
	const chat = chats.get(row.chatId)
	return chat && chat.kind !== 'group' ? { jid: chat.jid, name: chatNameOf(chat, names), me: false } : { jid: null, name: null, me: false }
}

const mediaOf = ({ mediaMime, mediaSize, mediaName }: MessageRow): MediaView | null =>
	mediaMime === null && mediaSize === null && mediaName === null ? null : { mime: mediaMime, size: mediaSize, name: mediaName }

const reactorJid = (key: proto.IMessageKey | null | undefined): string | null => (key?.fromMe ? null : jidNormalizedUser(key?.participant ?? key?.remoteJid ?? '') || null)

const reactionsOf = (row: MessageRow, { names }: Resolution): ReactionView[] =>
	(row.reactions ?? [])
		.filter((reaction) => reaction.text)
		.map((reaction) => {
			const jid = reactorJid(reaction.key)
			return { emoji: reaction.text as string, by: reaction.key?.fromMe ? me() : { jid, name: names(jid), me: false }, time: Number(reaction.senderTimestampMs) || null } // the store keeps the time as a number
		})

/** The messages these rows quote, from their own chats: one statement for each chat that has a quote. */
function quotedRows(sql: Sql, rows: readonly MessageRow[]): Map<string, MessageRow> {
	const wanted = new Map<ChatId, Set<string>>()
	for (const row of rows) if (row.quotedWaId !== null) wanted.set(row.chatId, (wanted.get(row.chatId) ?? new Set()).add(row.quotedWaId))
	const found = new Map<string, MessageRow>()
	for (const [chatId, waIds] of wanted) for (const quoted of getMessagesByWaIds(sql, chatId, [...waIds])) found.set(quoteKey(chatId, quoted.waId), quoted)
	return found
}

export interface Resolved {
	views: MessageView[]
	names: NameOf
	chats: ReadonlyMap<ChatId, ChatRow>
}

/**
 * The views of a page of messages. The names of every sender, quoted sender and reactor, and of the chats' other sides, come from one
 * contact lookup for the page; the quoted messages from one statement for each chat that has any.
 */
export function messageViews(sql: Sql, rows: readonly MessageRow[], chatRows: readonly ChatRow[]): Resolved {
	const chats = new Map(chatRows.map((chat) => [chat.id, chat]))
	const quoted = quotedRows(sql, rows)
	const jids = [...rows, ...quoted.values()].flatMap((row) => (row.reactions ?? []).map((reaction) => reactorJid(reaction.key)).concat(row.senderJid))
	const names = namesOf(sql, jids.concat(chatJids(chatRows)))
	const resolution: Resolution = { chats, names }
	const quotedView = (row: MessageRow): QuotedView | null => {
		if (row.quotedWaId === null) return null
		const target = quoted.get(quoteKey(row.chatId, row.quotedWaId))
		return target ? { id: messageKey(target.id), text: target.text === null ? null : clip(target.text, QUOTE_LENGTH), from: personOf(target, resolution) } : { id: null, text: null, from: null }
	}
	const views = rows.map(
		(row): MessageView => ({
			id: messageKey(row.id),
			chat: chatKey(row.chatId),
			time: row.ts,
			from: personOf(row, resolution),
			kind: row.kind,
			text: row.text,
			editedAt: row.editedAt,
			revokedAt: row.revokedAt,
			media: mediaOf(row),
			quoted: quotedView(row),
			reactions: reactionsOf(row, resolution),
		}),
	)
	return { views, names, chats }
}

/** Messages that leave their chat's page, so each says which chat it is in. */
export function messagesInChats(sql: Sql, rows: readonly MessageRow[]): MessageInChat[] {
	const { views, names, chats } = messageViews(sql, rows, getChats(sql, [...new Set(rows.map((row) => row.chatId))]))
	return views.map((view, at) => {
		const chat = chats.get((rows[at] as MessageRow).chatId) // the row at the same position
		return Object.assign(view, { chatName: chat ? chatNameOf(chat, names) : null }) // the view is this call's own
	})
}

/** Hits whose text is cut to an excerpt around the first of the query's words when it is long. */
export function searchHits(sql: Sql, rows: readonly MessageRow[], query: string): SearchHit[] {
	const words = wordsOf(query)
	return messagesInChats(sql, rows).map((message) => {
		const { text, isExcerpt } = excerptOf(message.text as string, words) // only a message with text is indexed, so a hit has some
		return Object.assign(message, { text, isExcerpt }) // the message is this call's own
	})
}

/** A chat's page of messages, newest first, with the chat itself named by the same contact lookup. */
export function messagePage(sql: Sql, chat: ChatRow, after: MessageId | null, limit: number): { chat: ChatView; items: MessageView[]; nextCursor: string | null } {
	const page = listMessages(sql, { chatId: chat.id, after, limit })
	const { views, names } = messageViews(sql, page.items, [chat])
	return { chat: chatView(chat, names), items: views, nextCursor: page.nextCursor }
}

export function searchPage(sql: Sql, request: SearchRequest): { items: SearchHit[]; nextCursor: string | null } {
	const page = searchMessages(sql, request)
	return { items: searchHits(sql, page.items, request.query), nextCursor: page.nextCursor }
}
