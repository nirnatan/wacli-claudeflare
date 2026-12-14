import * as v from 'valibot'
import { messageDetail, messagePage, searchPage } from '../read/messages'
import type { MessagesGetResult, MessagesListResult, MessagesSearchResult } from '../read/types'
import { getChat } from '../store/chats'
import { messageCursor, searchCursor } from '../store/ids'
import { getMessage } from '../store/messages'
import { chatIdOf, cursor, idText, messageIdOf, messageLimit, notFound, positionOf } from './params'
import { paramsOf } from './define'
import { defineRead } from './read'

export const MAX_QUERY_LENGTH = 1_000 // characters; a search reads at most 32 words

export const messageCommands = {
	'messages.list': defineRead({
		description:
			"Lists a chat's messages, newest first, 20 by default, with sender, text, quote, and reactions as a count per emoji; a field a message does not have is left out. A text over 2,000 characters is cut and marked `isExcerpt`; messages.get returns it whole and names who reacted.",
		params: paramsOf({ chat: idText('chat'), cursor, limit: messageLimit }),
		run: ({ sql }, params): MessagesListResult => messagePage(sql, getChat(sql, chatIdOf(params.chat)) ?? notFound('chat'), positionOf(params.cursor, messageCursor.decode), params.limit),
	}),
	// The words are message content and can be a phone number, so they come in a body, never in a URL (decision 13).
	'messages.search': defineRead({
		description:
			'Finds messages that contain every word of `query`, newest first, 20 by default, in all chats or in one `chat`, each with its chat and its reactions as a count per emoji. A text over 2,000 characters is cut around the first word found and marked `isExcerpt`.',
		params: paramsOf({
			query: v.pipe(v.string('query must be a string'), v.minLength(1, 'query must not be empty'), v.maxLength(MAX_QUERY_LENGTH, `query must be at most ${MAX_QUERY_LENGTH} characters`)),
			chat: v.optional(idText('chat')),
			cursor,
			limit: messageLimit,
		}),
		run: ({ sql }, params): MessagesSearchResult => {
			const chatId = params.chat === undefined ? null : (getChat(sql, chatIdOf(params.chat)) ?? notFound('chat')).id
			return searchPage(sql, { query: params.query, chatId, after: positionOf(params.cursor, searchCursor.decode), limit: params.limit })
		},
	}),
	'messages.get': defineRead({
		description: 'Returns one message by its `id`, with its whole text, its media size, its chat, and each reaction with who reacted and when.',
		params: paramsOf({ message: idText('message') }),
		run: ({ sql }, { message }): MessagesGetResult => ({ item: messageDetail(sql, getMessage(sql, messageIdOf(message)) ?? notFound('message')) }),
	}),
}
