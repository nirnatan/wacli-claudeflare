import * as v from 'valibot'
import { chatDetail, chatViews, findByName, lookupChats } from '../read/chats'
import type { ChatsGetResult, ChatsListResult, ChatsLookupResult } from '../read/types'
import { getChat, listChats } from '../store/chats'
import { chatCursor } from '../store/ids'
import { CHAT_KINDS } from '../store/types'
import { phone } from './auth'
import { chatIdOf, cursor, idText, limit, notFound, positionOf } from './params'
import { paramsOf } from './define'
import { defineRead } from './read'

export const MAX_NAME_LENGTH = 200 // characters; a search reads at most 8 words

const name = v.pipe(
	v.string('name must be a string'),
	v.minLength(1, 'name must not be empty'),
	v.maxLength(MAX_NAME_LENGTH, `name must be at most ${MAX_NAME_LENGTH} characters`),
)

export const chatCommands = {
	'chats.list': defineRead({
		description:
			'Lists chats, newest activity first, 50 by default, each with its id, JID, kind, name and unread count; `kind` filters, and `unread` keeps the chats with unread messages. Pass an `id` to chats.get or messages.list. A chat that gets a message between two pages can be skipped, because the order is by last activity.',
		params: paramsOf({ kind: v.optional(v.picklist(CHAT_KINDS, `kind must be one of ${CHAT_KINDS.join(', ')}`)), unread: v.optional(v.boolean('unread must be a boolean'), false), cursor, limit }),
		run: ({ sql }, params): ChatsListResult => {
			const page = listChats(sql, { kind: params.kind, unread: params.unread, after: positionOf(params.cursor, chatCursor.decode), limit: params.limit })
			return { items: chatViews(sql, page.items), nextCursor: page.nextCursor }
		},
	}),
	'chats.get': defineRead({
		description: "Returns one chat by its `id`, with both forms of a person's JID and, for a group, its description and members with their names. `group` is null when the service has not stored the group's details.",
		params: paramsOf({ chat: idText('chat') }),
		run: ({ sql }, { chat }): ChatsGetResult => ({ item: chatDetail(sql, getChat(sql, chatIdOf(chat)) ?? notFound('chat')) }),
	}),
	// A phone number and a name are private, so they come in a body, never in a URL (decision 13). `phone` is the same rule `auth.start` applies.
	'chats.lookup': defineRead({
		description:
			'Finds a person or a group: by `phone` with its country code, or by `name`, one of the two. A name matches chat names, group subjects and contact names, case and accents ignored, each word you give starting a word of the name. `items` are chats, newest first; `contacts` the people matching a name, each with the `chat` id to read or null. Empty means nothing stored.',
		params: v.pipe(
			paramsOf({ phone: v.optional(phone), name: v.optional(name), limit }),
			v.rawTransform(({ dataset, addIssue, NEVER }) => {
				const { phone: number, name: text, limit: size } = dataset.value
				if (number !== undefined && text === undefined) return { phone: number, limit: size }
				if (text !== undefined && number === undefined) return { name: text, limit: size }
				addIssue({ message: 'give exactly one of phone and name' })
				return NEVER
			}),
		),
		run: ({ sql }, params): ChatsLookupResult => (params.phone === undefined ? findByName(sql, params.name, params.limit) : lookupChats(sql, params.phone)),
	}),
}
