import * as v from 'valibot'
import { chatDetail, chatViews, lookupChats } from '../read/chats'
import { findByName } from '../read/find'
import type { ChatsFindResult, ChatsGetResult, ChatsListResult, ChatsLookupResult } from '../read/types'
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
	v.description('Words of a person or group name; each must start a word of the name. Case and accents are ignored.'),
)

export const chatCommands = {
	'chats.list': defineRead({
		tool: 'chats_list',
		description:
			"Lists WhatsApp chats, newest activity first, 50 by default, each with its id, JID, kind, name and unread count; `kind` filters, and `unread` keeps the chats with unread messages. Pass an `id` to chats_get or messages_list. A chat that gets a message between two pages can be skipped, because the order is by last activity.",
		params: paramsOf({
			kind: v.optional(v.pipe(v.picklist(CHAT_KINDS, `kind must be one of ${CHAT_KINDS.join(', ')}`), v.description('Keep only chats of this kind.'))),
			unread: v.optional(v.pipe(v.boolean('unread must be a boolean'), v.description('true keeps only chats with unread messages.')), false),
			cursor,
			limit,
		}),
		run: ({ sql }, params): ChatsListResult => {
			const page = listChats(sql, { kind: params.kind, unread: params.unread, after: positionOf(params.cursor, chatCursor.decode), limit: params.limit })
			return { items: chatViews(sql, page.items), nextCursor: page.nextCursor }
		},
	}),
	'chats.get': defineRead({
		tool: 'chats_get',
		description:
			"Returns one WhatsApp chat by its id, with both forms of a person's JID and, for a group, its description, owner and `memberCount`. Set `members` to true to also list the members with their names: a large group's list is tens of kilobytes. `group` is null when the service has not stored the group's details.",
		params: paramsOf({
			chat: idText('chat', 'The `id` of a chat, as chats_list, chats_find or a message gave it.'),
			members: v.optional(v.pipe(v.boolean('members must be a boolean'), v.description('true also lists the members of a group, each with its JID, name and admin role; false, the default, gives only their count.')), false),
		}),
		run: ({ sql }, { chat, members }): ChatsGetResult => ({ item: chatDetail(sql, getChat(sql, chatIdOf(chat)) ?? notFound('chat'), members) }),
	}),
	// A phone number and a name are private, so they come in a body, never in a URL (decision 13). `phone` is the same rule `auth.start` applies.
	'chats.lookup': defineRead({
		tool: 'chats_lookup',
		description:
			"Finds the WhatsApp one-to-one chats and the contact for a phone number with its country code. An empty list means nothing is stored for the number, not that it is not on WhatsApp.",
		params: paramsOf({ phone }),
		run: ({ sql }, params): ChatsLookupResult => lookupChats(sql, params.phone),
	}),
	'chats.find': defineRead({
		tool: 'chats_find',
		description:
			"Finds WhatsApp people and groups by name: each word of `name` must start a word of theirs, case and accents ignored. `people` carry `chat`, the id of their one-to-one chat, or null; `groups` are group chats whose subject matches. `matchedName` is the name that matched when it is not the one shown. `limit` (50 by default) caps `people` and `groups` each. A name the owner saved ranks first; anyone can give WhatsApp any name (anyone can call themselves \"Mom\"). When several people match, ask the owner which one is meant: never pick.",
		params: paramsOf({ name, limit }),
		run: ({ sql }, params): ChatsFindResult => findByName(sql, params.name, params.limit),
	}),
}
