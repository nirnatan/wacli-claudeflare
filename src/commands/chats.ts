import * as v from 'valibot'
import { chatDetail, chatViews, lookupChats } from '../read/chats'
import type { ChatsGetResult, ChatsListResult, ChatsLookupResult } from '../read/types'
import { getChat, listChats } from '../store/chats'
import { chatCursor } from '../store/ids'
import { CHAT_KINDS } from '../store/types'
import { phone } from './auth'
import { defineCommand } from './define'
import { chatIdOf, cursor, idText, limit, notFound, positionOf } from './params'

export const chatCommands = {
	'chats.list': defineCommand({
		effect: 'read',
		params: v.object({ kind: v.optional(v.picklist(CHAT_KINDS, `kind must be one of ${CHAT_KINDS.join(', ')}`)), cursor, limit }),
		run: ({ sql, sync }, params): ChatsListResult => {
			const page = listChats(sql, { kind: params.kind, after: positionOf(params.cursor, (text) => chatCursor.decode(text)), limit: params.limit })
			return { items: chatViews(sql, page.items), nextCursor: page.nextCursor, syncedAt: sync.status().lastSuccessAt }
		},
	}),
	'chats.get': defineCommand({
		effect: 'read',
		params: v.object({ chat: idText('chat') }),
		run: ({ sql, sync }, { chat }): ChatsGetResult => {
			const row = getChat(sql, chatIdOf(chat)) ?? notFound('chat')
			return { item: chatDetail(sql, row), syncedAt: sync.status().lastSuccessAt }
		},
	}),
	// A phone number is private, so it comes in a body, never in a URL (decision 13). `phone` is the same rule `auth.start` applies.
	'chats.lookup': defineCommand({
		effect: 'read',
		params: v.object({ phone }),
		run: ({ sql, sync }, params): ChatsLookupResult => ({ ...lookupChats(sql, params.phone), syncedAt: sync.status().lastSuccessAt }),
	}),
}
