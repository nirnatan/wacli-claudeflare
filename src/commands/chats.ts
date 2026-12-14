import * as v from 'valibot'
import { chatDetail, chatViews, lookupChats } from '../read/chats'
import type { ChatsGetResult, ChatsListResult, ChatsLookupResult } from '../read/types'
import { getChat, listChats } from '../store/chats'
import { chatCursor } from '../store/ids'
import { CHAT_KINDS } from '../store/types'
import { phone } from './auth'
import { chatIdOf, cursor, idText, limit, notFound, positionOf } from './params'
import { defineRead } from './read'

export const chatCommands = {
	'chats.list': defineRead({
		params: v.object({ kind: v.optional(v.picklist(CHAT_KINDS, `kind must be one of ${CHAT_KINDS.join(', ')}`)), cursor, limit }),
		run: ({ sql }, params): ChatsListResult => {
			const page = listChats(sql, { kind: params.kind, after: positionOf(params.cursor, chatCursor.decode), limit: params.limit })
			return { items: chatViews(sql, page.items), nextCursor: page.nextCursor }
		},
	}),
	'chats.get': defineRead({
		params: v.object({ chat: idText('chat') }),
		run: ({ sql }, { chat }): ChatsGetResult => ({ item: chatDetail(sql, getChat(sql, chatIdOf(chat)) ?? notFound('chat')) }),
	}),
	// A phone number is private, so it comes in a body, never in a URL (decision 13). `phone` is the same rule `auth.start` applies.
	'chats.lookup': defineRead({
		params: v.object({ phone }),
		run: ({ sql }, params): ChatsLookupResult => lookupChats(sql, params.phone),
	}),
}
