import * as v from 'valibot'
import { messagePage, messagesInChats, searchPage } from '../read/messages'
import type { MessagesGetResult, MessagesListResult, MessagesSearchResult } from '../read/types'
import { getChat } from '../store/chats'
import { messageCursor, searchCursor } from '../store/ids'
import { getMessage } from '../store/messages'
import { defineCommand } from './define'
import { chatIdOf, cursor, idText, limit, messageIdOf, notFound, positionOf } from './params'

export const MAX_QUERY_LENGTH = 1_000 // characters; a search reads at most 32 words

export const messageCommands = {
	'messages.list': defineCommand({
		effect: 'read',
		params: v.object({ chat: idText('chat'), cursor, limit }),
		run: ({ sql, sync }, params): MessagesListResult => {
			const chat = getChat(sql, chatIdOf(params.chat)) ?? notFound('chat')
			const page = messagePage(sql, chat, positionOf(params.cursor, (text) => messageCursor.decode(text)), params.limit)
			return { ...page, syncedAt: sync.status().lastSuccessAt }
		},
	}),
	// The words are message content and can be a phone number, so they come in a body, never in a URL (decision 13).
	'messages.search': defineCommand({
		effect: 'read',
		params: v.object({
			query: v.pipe(v.string('query must be a string'), v.minLength(1, 'query must not be empty'), v.maxLength(MAX_QUERY_LENGTH, `query must be at most ${MAX_QUERY_LENGTH} characters`)),
			chat: v.optional(idText('chat')),
			cursor,
			limit,
		}),
		run: ({ sql, sync }, params): MessagesSearchResult => {
			const chatId = params.chat === undefined ? null : (getChat(sql, chatIdOf(params.chat)) ?? notFound('chat')).id
			const page = searchPage(sql, { query: params.query, chatId, after: positionOf(params.cursor, (text) => searchCursor.decode(text)), limit: params.limit })
			return { ...page, syncedAt: sync.status().lastSuccessAt }
		},
	}),
	'messages.get': defineCommand({
		effect: 'read',
		params: v.object({ message: idText('message') }),
		run: ({ sql, sync }, { message }): MessagesGetResult => {
			const row = getMessage(sql, messageIdOf(message)) ?? notFound('message')
			return { item: messagesInChats(sql, [row])[0] as MessagesGetResult['item'], syncedAt: sync.status().lastSuccessAt } // one row in, one view out
		},
	}),
}
