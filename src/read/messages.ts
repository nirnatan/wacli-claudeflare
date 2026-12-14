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
import { isoTime, isoTimeOrNull } from './time'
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
export function excerptOf<Text extends string | null>(text: Text, words: readonly string[]): { text: Text | string; isExcerpt: boolean } {
	if (text === null || text.length <= EXCERPT_LENGTH) return { text, isExcerpt: false }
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
			return { emoji: reaction.text as string, by: reaction.key?.fromMe ? me() : { jid, name: names(jid), me: false }, time: isoTimeOrNull(Number(reaction.senderTimestampMs) || null) } // the store keeps the time as a number
		})

/** The messages these rows quote, from their own chats: one statement for each chat that has a quote. */
function quotedRows(sql: Sql, rows: readonly MessageRow[]): Map<string, MessageRow> {
	const wanted = new Map<ChatId, Set<string>>()
	for (const row of rows) if (row.quotedWaId !== null) wanted.set(row.chatId, (wanted.get(row.chatId) ?? new Set()).add(row.quotedWaId))
	const found = new Map<string, MessageRow>()
	for (const [chatId, waIds] of wanted) for (const quoted of getMessagesByWaIds(sql, chatId, [...waIds])) found.set(quoteKey(chatId, quoted.waId), quoted)
	return found
}

/**
 * What a page of messages needs to build its views. The names of every sender, quoted sender and reactor, and of the chats' other sides,
 * come from one contact lookup for the page; the quoted messages from one statement for each chat that has any.
 */
function resolve(sql: Sql, rows: readonly MessageRow[], chatRows: readonly ChatRow[]): Resolution & { quoted: ReadonlyMap<string, MessageRow> } {
	const chats = new Map(chatRows.map((chat) => [chat.id, chat]))
	const quoted = quotedRows(sql, rows)
	const jids = [...rows, ...quoted.values()].flatMap((row) => (row.reactions ?? []).map((reaction) => reactorJid(reaction.key)).concat(row.senderJid))
	return { chats, quoted, names: namesOf(sql, jids.concat(chatJids(chatRows))) }
}

type Resolved = ReturnType<typeof resolve>

function quotedView(row: MessageRow, resolved: Resolved): QuotedView | null {
	if (row.quotedWaId === null) return null
	const target = resolved.quoted.get(quoteKey(row.chatId, row.quotedWaId))
	return target ? { id: messageKey(target.id), text: target.text === null ? null : clip(target.text, QUOTE_LENGTH), from: personOf(target, resolved) } : { id: null, text: null, from: null }
}

const messageView = (row: MessageRow, resolved: Resolved): MessageView => ({
	id: messageKey(row.id),
	chat: chatKey(row.chatId),
	time: isoTime(row.ts),
	from: personOf(row, resolved),
	kind: row.kind,
	text: row.text,
	editedAt: isoTimeOrNull(row.editedAt),
	revokedAt: isoTimeOrNull(row.revokedAt),
	media: mediaOf(row),
	quoted: quotedView(row, resolved),
	reactions: reactionsOf(row, resolved),
})

/** A message away from its chat's page: it says which chat it is in. */
function inChat(row: MessageRow, resolved: Resolved): MessageInChat {
	const chat = resolved.chats.get(row.chatId)
	return { ...messageView(row, resolved), chatName: chat ? chatNameOf(chat, resolved.names) : null }
}

const resolveInChats = (sql: Sql, rows: readonly MessageRow[]): Resolved => resolve(sql, rows, getChats(sql, [...new Set(rows.map((row) => row.chatId))]))

export const messageInChat = (sql: Sql, row: MessageRow): MessageInChat => inChat(row, resolveInChats(sql, [row]))

/** A chat's page of messages, newest first, with the chat itself named by the same contact lookup. */
export function messagePage(sql: Sql, chat: ChatRow, after: MessageId | null, limit: number): { chat: ChatView; items: MessageView[]; nextCursor: string | null } {
	const page = listMessages(sql, { chatId: chat.id, after, limit })
	const resolved = resolve(sql, page.items, [chat])
	return { chat: chatView(chat, resolved.names), items: page.items.map((row) => messageView(row, resolved)), nextCursor: page.nextCursor }
}

/** Hits whose text is cut to an excerpt around the first of the query's words when it is long. */
export function searchPage(sql: Sql, request: SearchRequest): { items: SearchHit[]; nextCursor: string | null } {
	const page = searchMessages(sql, request)
	const resolved = resolveInChats(sql, page.items)
	const words = wordsOf(request.query)
	return { items: page.items.map((row) => ({ ...inChat(row, resolved), ...excerptOf(row.text, words) })), nextCursor: page.nextCursor }
}
