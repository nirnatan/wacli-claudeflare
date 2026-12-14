import type { ChatKind, MessageKind } from '../store/types'

/**
 * What the read commands return, written once for the REST routes, the MCP tools (PR 8b) and the tests.
 *
 * Every time is an ISO 8601 string in UTC with milliseconds (`2026-12-14T09:30:00.000Z`), in every field of every result, because a
 * language model reads it without arithmetic and a client parses it in one call; the store keeps milliseconds and the views convert.
 * Every id is opaque: a client passes it back as it got it. A JID appears only in a body, never in a URL.
 */
export type IsoTime = string

/** Someone in a conversation. `me` is the account's owner, whose JID and name the store does not keep, so both are null. */
export interface Person {
	jid: string | null
	name: string | null // the saved name, else the verified business name, else the name the person gave WhatsApp; null when the store knows none
	me: boolean
}

export interface ChatView {
	id: string // chat_<n>
	jid: string // the form first seen: a phone-number JID or a LID for a person, a group's own JID
	altJid: string | null // the other form of a person's JID, once known
	kind: ChatKind
	isGroup: boolean
	name: string | null // a group's subject; for a person the contact's name, else WhatsApp's name for the chat
	lastMessageAt: IsoTime | null // null for a chat with no stored message
	unreadCount: number // approximate: counted from the messages stored here, so it can differ from the phone's
	archived: boolean
	pinned: boolean
}

export interface GroupMember {
	jid: string
	altJid: string | null
	name: string | null
	admin: 'admin' | 'superadmin' | null
}

export interface GroupView {
	description: string | null
	ownerJid: string | null
	participants: GroupMember[] // as of the last group event the service stored
}

export interface ChatDetail extends ChatView {
	group: GroupView | null // null unless the chat is a group whose details the service has stored
}

export interface MediaView {
	mime: string | null
	size: number | null // bytes
	name: string | null // a document's file name
}

/** What a message quotes. `id` is null when the quoted message is not stored (it came before the first sync, or was deleted); `text` and `from` are then null too. */
export interface QuotedView {
	id: string | null
	text: string | null
	from: Person | null
}

export interface ReactionView {
	emoji: string
	by: Person
	time: IsoTime | null
}

export interface MessageView {
	id: string // msg_<n>; ids rise with time, and newer messages have higher ids
	chat: string // chat_<n>
	time: IsoTime // when WhatsApp stamped it
	from: Person
	kind: MessageKind
	text: string | null // the text, or a media message's caption; null for a revoked message and for media with no caption
	editedAt: IsoTime | null // set when the text shown is an edit
	revokedAt: IsoTime | null // set when the sender deleted it for everyone; the text is gone
	media: MediaView | null // the kind and its details, never the bytes (media download is PR 10)
	quoted: QuotedView | null
	reactions: ReactionView[]
}

/** A message away from its chat's page: it says which chat. */
export interface MessageInChat extends MessageView {
	chatName: string | null
}

/** A search hit. `text` is a short excerpt around the first word found when the message is long, and `isExcerpt` says so; `messages.get` has the whole text. */
export interface SearchHit extends MessageInChat {
	isExcerpt: boolean
}

export interface ContactView {
	pn: string | null // phone-number JID
	lid: string | null
	name: string | null // as `Person.name`
	savedName: string | null
	pushName: string | null
	verifiedName: string | null
}

export interface Listed<T> {
	items: T[]
	nextCursor: string | null // pass it back as `cursor` for the next page; null on the last page
}

export interface One<T> {
	item: T
}

/** What every read result carries besides its own fields: the time of the last successful sync, so a caller can tell how stale the data is; null before the first one. */
export interface Synced {
	syncedAt: IsoTime | null
}

/** What each read command returns; `defineRead` adds `Synced` to every one. */
export type ChatsListResult = Listed<ChatView>
export type ChatsGetResult = One<ChatDetail>
export interface ChatsLookupResult {
	items: ChatView[] // the one-to-one chats held under the number or under the LID the contact has for it, newest activity first; empty when there is none
	contact: ContactView | null
}
export type MessagesListResult = Listed<MessageView> & { chat: ChatView }
export type MessagesSearchResult = Listed<SearchHit>
export type MessagesGetResult = One<MessageInChat>
export type ContactsListResult = Listed<ContactView>
