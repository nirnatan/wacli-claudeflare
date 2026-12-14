import * as v from 'valibot'
import { chatDetail, chatViews, lookupChats } from '../read/chats'
import type { ChatsGetResult, ChatsListResult, ChatsLookupResult } from '../read/types'
import { getChat, listChats } from '../store/chats'
import { chatCursor } from '../store/ids'
import { CHAT_KINDS } from '../store/types'
import { phone } from './auth'
import { chatIdOf, cursor, idText, limit, notFound, positionOf } from './params'
import { paramsOf } from './define'
import { defineRead } from './read'

export const chatCommands = {
	'chats.list': defineRead({
		description:
			'Lists chats, newest activity first, 50 by default, each with its id, JID, kind, name and unread count; `kind` filters. Pass an `id` to chats.get or messages.list. A chat that gets a message between two pages can be skipped, because the order is by last activity.',
		params: paramsOf({ kind: v.optional(v.picklist(CHAT_KINDS, `kind must be one of ${CHAT_KINDS.join(', ')}`)), cursor, limit }),
		run: ({ sql }, params): ChatsListResult => {
			const page = listChats(sql, { kind: params.kind, after: positionOf(params.cursor, chatCursor.decode), limit: params.limit })
			return { items: chatViews(sql, page.items), nextCursor: page.nextCursor }
		},
	}),
	'chats.get': defineRead({
		description: "Returns one chat by its `id`, with both forms of a person's JID and, for a group, its description and members with their names. `group` is null when the service has not stored the group's details.",
		params: paramsOf({ chat: idText('chat') }),
		run: ({ sql }, { chat }): ChatsGetResult => ({ item: chatDetail(sql, getChat(sql, chatIdOf(chat)) ?? notFound('chat')) }),
	}),
	// A phone number is private, so it comes in a body, never in a URL (decision 13). `phone` is the same rule `auth.start` applies.
	'chats.lookup': defineRead({
		description:
			'Finds the one-to-one chats and the contact for a phone number with its country code. An empty list means nothing is stored for the number, not that it is not on WhatsApp.',
		params: paramsOf({ phone }),
		run: ({ sql }, params): ChatsLookupResult => lookupChats(sql, params.phone),
	}),
}
