import * as v from 'valibot'
import { messageDetail, messagePage, searchPage, sincePage } from '../read/messages'
import { ISO_TIME, isoTimeOrNull } from '../read/time'
import type { MessagesGetResult, MessagesListResult, MessagesSearchResult, MessagesSinceResult } from '../read/types'
import { getChat } from '../store/chats'
import { messageCursor, messageIdBase, searchCursor, sinceCursor } from '../store/ids'
import { getMessage, SINCE_SCAN_ROWS } from '../store/messages'
import type { EpochMs } from '../store/types'
import { chatIdOf, cursor, idText, messageIdOf, messageLimit, notFound, positionOf } from './params'
import { paramsOf } from './define'
import { defineRead } from './read'

const exists = (text: string): boolean => isoTimeOrNull(Date.parse(text))?.slice(0, 19) === text.slice(0, 19) // V8 reads 2026-02-30 as March 2 and 24:00:00 as the next day

const since = v.config(
	v.pipe(
		v.string('since must be a string'),
		v.regex(ISO_TIME, 'since must be an ISO 8601 time in UTC ending in Z'),
		v.description('An ISO 8601 time in UTC ending in Z, for example 2026-12-14T09:30:00Z; keeps messages stamped at or after it. It must be a date and a time that exist.'),
		v.check(exists, 'since must be a date and a time that exist'),
		v.transform((text) => Date.parse(text) as EpochMs),
	),
	{ abortPipeEarly: true }, // a text that is not ISO gets the one rule it broke
)

export const MAX_QUERY_LENGTH = 1_000 // characters; a search reads at most 32 words

export const messageCommands = {
	'messages.list': defineRead({
		tool: 'messages_list',
		description:
			"Lists one WhatsApp chat's messages, newest first, 20 by default, with sender, text, quote, and reactions as a count per emoji; a field a message does not have is left out. `since` keeps the messages stamped at or after a time, such as the start of today. A text over 2,000 characters is cut and marked `isExcerpt`; messages_get returns it whole and names who reacted.",
		params: paramsOf({ chat: idText('chat', 'The `id` of the chat.'), since: v.optional(since), cursor, limit: messageLimit }),
		run: ({ sql }, params): MessagesListResult =>
			messagePage(sql, getChat(sql, chatIdOf(params.chat)) ?? notFound('chat'), { after: positionOf(params.cursor, messageCursor.decode), since: params.since ?? null, limit: params.limit }),
	}),
	// The words are message content and can be a phone number, so they come in a body, never in a URL (decision 13).
	'messages.search': defineRead({
		tool: 'messages_search',
		description:
			"Finds WhatsApp messages that contain every word of `query`, newest first, 20 by default, in every chat or in one `chat`, each with its chat and its reactions as a count per emoji. A text over 2,000 characters is cut around the first word found and marked `isExcerpt`.",
		params: paramsOf({
			query: v.pipe(
				v.string('query must be a string'),
				v.minLength(1, 'query must not be empty'),
				v.maxLength(MAX_QUERY_LENGTH, `query must be at most ${MAX_QUERY_LENGTH} characters`),
				v.description('Words to find; a message must contain every one. They are words, not search syntax.'),
			),
			chat: v.optional(idText('chat', 'The `id` of a chat, to search only that chat; leave out to search every chat.')),
			cursor,
			limit: messageLimit,
		}),
		run: ({ sql }, params): MessagesSearchResult => {
			const chatId = params.chat === undefined ? null : (getChat(sql, chatIdOf(params.chat)) ?? notFound('chat')).id
			return searchPage(sql, { query: params.query, chatId, after: positionOf(params.cursor, searchCursor.decode), limit: params.limit })
		},
	}),
	// A time is no secret and its digit runs are at most 4 long, and a message id is letters, so both travel in the URL like a cursor: `GET /messages?since=...`.
	'messages.since': defineRead({
		tool: 'messages_since',
		description: `The WhatsApp inbox: messages of every chat, newest first, 20 by default, as messages_list shows them plus \`chat\` and \`chatName\`. With neither \`since\` nor \`after\` it lists the newest messages. \`incoming\` keeps others' messages. \`since\` keeps those stamped at or after a time; \`after\` (a message id) those after it in time order, never itself, so a message stored later with an older time is not found by it: keep a margin with \`since\`. A sync can store a message a sync interval or more after its stamp, or hours after when the owner has set sleeping hours, and nothing records arrival: for what came since your last call, pass \`since\` earlier than that call by more than the longest gap between syncs (a day covers a night) and drop the ids you have seen. A page reads at most ${SINCE_SCAN_ROWS} messages: a short or empty page with a \`nextCursor\` means keep going.`,
		params: paramsOf({
			since: v.optional(since),
			after: v.optional(idText('after', 'The `id` of a message: keeps messages after it in time order.')),
			incoming: v.optional(v.pipe(v.boolean('incoming must be a boolean'), v.description("true keeps only other people's messages, not the owner's own.")), false),
			cursor,
			limit: messageLimit,
		}),
		run: ({ sql }, params): MessagesSinceResult => {
			const after = params.after === undefined ? 0 : (getMessage(sql, messageIdOf(params.after)) ?? notFound('message')).id + 1 // a stale id is told, not read as an empty page
			const fromId = Math.max(params.since === undefined ? 0 : messageIdBase(params.since), after)
			return sincePage(sql, { fromId, sinceMs: params.since ?? null, incoming: params.incoming, before: positionOf(params.cursor, sinceCursor.decode), limit: params.limit })
		},
	}),
	'messages.get': defineRead({
		tool: 'messages_get',
		description:
			"Returns one WhatsApp message by its id, with its whole text, its media size, its chat, and each reaction with who reacted and when. media_get downloads the file of a message that has `media`.",
		params: paramsOf({ message: idText('message', 'The `id` of the message.') }),
		run: ({ sql }, { message }): MessagesGetResult => ({ item: messageDetail(sql, getMessage(sql, messageIdOf(message)) ?? notFound('message')) }),
	}),
}
