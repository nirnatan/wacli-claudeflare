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
import type { ChatView, MediaDetail, MessageDetail, MessageView, Person, QuotedView, ReactionView, SearchHit } from './types'

export const QUOTE_LENGTH = 300 // characters of a quoted message's text
export const TEXT_BOUND = 2_000 // characters of a text in a list or a search: about 300 words, so only an essay is cut; messages.get has the whole text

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

const TOKEN = /[\p{L}\p{N}\p{Co}\p{M}]+/gu // a word as FTS5's unicode61 tokenizer reads it: a combining mark belongs to its letter

/** A word as `remove_diacritics 2` compares it: lower case, and a Latin letter without its accents; other scripts keep their marks, as the index does. */
const fold = (word: string): string => word.replace(/\p{Script=Latin}[\u0300-\u036f]*/gu, (letter) => letter.normalize('NFD').replace(/[\u0300-\u036f]/g, '')).toLowerCase()

/** The middle of the first word in the text that the index would match to one of the words, in the text's own positions; null when none is. */
function middleOfFirst(text: string, words: readonly string[]): number | null {
	const wanted = new Set(words.map(fold))
	for (const { 0: token, index } of text.matchAll(TOKEN)) if (wanted.has(fold(token))) return index + Math.floor(token.length / 2)
	return null
}

/**
 * The one rule for a text in a list: whole up to `TEXT_BOUND` characters; a longer one cut to that bound, from its start in a list and
 * centred on the first word found in a search, with an ellipsis at each cut end and `isExcerpt` set.
 */
export function cutText(text: string | null, words: readonly string[] | null): { text?: string; isExcerpt?: true } {
	if (text === null) return {}
	if (text.length <= TEXT_BOUND) return { text }
	const middle = words === null ? null : middleOfFirst(text, words)
	const start = middle === null ? 0 : Math.min(Math.max(middle - TEXT_BOUND / 2, 0), text.length - TEXT_BOUND)
	const end = start + TEXT_BOUND
	return { text: `${start > 0 ? '…' : ''}${cut(text, start, end)}${end < text.length ? '…' : ''}`, isExcerpt: true }
}

/** The tokens of the query as FTS5 sees them, without punctuation, for finding the match in a text. */
export const wordsOf = (query: string): string[] => queryWords(query).flatMap((word) => [...word.matchAll(TOKEN)].map(([token]) => token))

/** A view leaves out what the store does not know: `undefined` is dropped from the JSON body, so absent means none. */
const given = <T>(value: T | null): T | undefined => value ?? undefined

const me = (): Person => ({ me: true })

const someone = (jid: string | null, name: string | null): Person => ({ jid: given(jid), name: given(name), me: false })

const quoteKey = (chatId: number, waId: string): string => `${chatId}:${waId}`

interface Resolution {
	chats: ReadonlyMap<ChatId, ChatRow>
	names: NameOf
}

/** Who sent it. A group's message names its sender; in any other chat the other side is the chat itself. */
function personOf(row: Pick<MessageRow, 'fromMe' | 'senderJid' | 'chatId'>, { chats, names }: Resolution): Person {
	if (row.fromMe) return me()
	if (row.senderJid !== null) return someone(row.senderJid, names(row.senderJid))
	const chat = chats.get(row.chatId)
	return chat && chat.kind !== 'group' ? someone(chat.jid, chatNameOf(chat, names)) : someone(null, null)
}

/** A list leaves out the size; `messages.get` has it. Nothing at all when the store has no detail. */
const mediaOf = ({ mediaMime, mediaSize, mediaName }: MessageRow, detail: boolean): MediaDetail | undefined =>
	mediaMime === null && mediaName === null && (mediaSize === null || !detail) ? undefined : { mime: given(mediaMime), name: given(mediaName), size: detail ? given(mediaSize) : undefined }

const reactorJid = (key: proto.IMessageKey | null | undefined): string | null => (key?.fromMe ? null : jidNormalizedUser(key?.participant ?? key?.remoteJid ?? '') || null)

function reactionsOf(row: MessageRow, { names }: Resolution): ReactionView[] | undefined {
	const shown = (row.reactions ?? []).flatMap((reaction) => {
		const jid = reactorJid(reaction.key)
		const time = given(isoTimeOrNull(Number(reaction.senderTimestampMs) || null)) // the store keeps the time as a number
		return reaction.text ? [{ emoji: reaction.text, by: reaction.key?.fromMe ? me() : someone(jid, names(jid)), time }] : [] // an empty text is a removal
	})
	return shown.length === 0 ? undefined : shown
}

/** The messages these rows quote, from their own chats: one statement for each chat that has a quote. */
function quotedRows(sql: Sql, rows: readonly MessageRow[]): Map<string, MessageRow> {
	const wanted = new Map<ChatId, Set<string>>()
	for (const row of rows) if (row.quotedWaId !== null) wanted.set(row.chatId, (wanted.get(row.chatId) ?? new Set()).add(row.quotedWaId))
	const found = new Map<string, MessageRow>()
	for (const [chatId, waIds] of wanted) for (const quoted of getMessagesByWaIds(sql, chatId, [...waIds])) found.set(quoteKey(chatId, quoted.waId), quoted)
	return found
}

/**
 * What a page of messages needs to build its views. The names of every sender, reactor and quoted sender, and of the chats' other sides,
 * come from one contact lookup for the page; the quoted messages from one statement for each chat that has any. A quoted message shows
 * its sender and text only, so its reactors are not looked up.
 */
function resolve(sql: Sql, rows: readonly MessageRow[], chatRows: readonly ChatRow[]): Resolution & { quoted: ReadonlyMap<string, MessageRow> } {
	const chats = new Map(chatRows.map((chat) => [chat.id, chat]))
	const quoted = quotedRows(sql, rows)
	const reactors = rows.flatMap((row) => (row.reactions ?? []).map((reaction) => reactorJid(reaction.key)))
	const senders = [...rows, ...quoted.values()].map((row) => row.senderJid)
	return { chats, quoted, names: namesOf(sql, [...reactors, ...senders, ...chatJids(chatRows)]) }
}

type Resolved = ReturnType<typeof resolve>

function quotedView(row: MessageRow, resolved: Resolved): QuotedView | undefined {
	if (row.quotedWaId === null) return undefined
	const target = resolved.quoted.get(quoteKey(row.chatId, row.quotedWaId))
	return target ? { id: messageKey(target.id), text: target.text === null ? undefined : clip(target.text, QUOTE_LENGTH), from: personOf(target, resolved) } : { id: null }
}

/** A list cuts a long text from its start, a search around the words it found; `messages.get` keeps the text whole and adds what a list leaves out. */
type Shape = { kind: 'list' } | { kind: 'search'; words: readonly string[] } | { kind: 'detail' }

const messageView = (row: MessageRow, resolved: Resolved, shape: Shape): MessageDetail => ({
	id: messageKey(row.id),
	chat: chatKey(row.chatId),
	time: isoTime(row.ts),
	from: personOf(row, resolved),
	kind: row.kind,
	...(shape.kind === 'detail' ? { text: given(row.text) } : cutText(row.text, shape.kind === 'search' ? shape.words : null)),
	editedAt: given(isoTimeOrNull(row.editedAt)),
	revokedAt: given(isoTimeOrNull(row.revokedAt)),
	media: mediaOf(row, shape.kind === 'detail'),
	quoted: quotedView(row, resolved),
	reactions: reactionsOf(row, resolved),
})

/** A message away from its chat's page: it says which chat it is in. */
function inChat(row: MessageRow, resolved: Resolved, shape: Shape): MessageDetail {
	const chat = resolved.chats.get(row.chatId)
	return { ...messageView(row, resolved, shape), chatName: chat ? given(chatNameOf(chat, resolved.names)) : undefined }
}

const resolveInChats = (sql: Sql, rows: readonly MessageRow[]): Resolved => resolve(sql, rows, getChats(sql, [...new Set(rows.map((row) => row.chatId))]))

export const messageDetail = (sql: Sql, row: MessageRow): MessageDetail => inChat(row, resolveInChats(sql, [row]), { kind: 'detail' })

/** A chat's page of messages, newest first, with the chat itself named by the same contact lookup. */
export function messagePage(sql: Sql, chat: ChatRow, after: MessageId | null, limit: number): { chat: ChatView; items: MessageView[]; nextCursor: string | null } {
	const page = listMessages(sql, { chatId: chat.id, after, limit })
	const resolved = resolve(sql, page.items, [chat])
	return { chat: chatView(chat, resolved.names), items: page.items.map((row) => messageView(row, resolved, { kind: 'list' })), nextCursor: page.nextCursor }
}

/** Hits whose long text is cut around the first of the query's words. */
export function searchPage(sql: Sql, request: SearchRequest): { items: SearchHit[]; nextCursor: string | null } {
	const page = searchMessages(sql, request)
	const resolved = resolveInChats(sql, page.items)
	const shape: Shape = { kind: 'search', words: wordsOf(request.query) }
	return { items: page.items.map((row) => inChat(row, resolved, shape)), nextCursor: page.nextCursor }
}
