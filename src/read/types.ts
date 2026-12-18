import type { ChatKind, MessageKind } from '../store/types'
import type { SyncErrorCode, SyncOutcome } from '../wa/sync-state'

/**
 * What the read commands return, written once for the REST routes, the MCP tools (PR 8b) and the tests.
 *
 * Every time is an ISO 8601 string in UTC with milliseconds (`2026-12-14T09:30:00.000Z`), in every field of every result, because a
 * language model reads it without arithmetic and a client parses it in one call; the store keeps milliseconds and the views convert.
 * Every id is opaque: a client passes it back as it got it. A JID appears only in a body, never in a URL.
 */
export type IsoTime = string

/**
 * Someone in a conversation. In a message view a field the store does not know is left out, never null or false: `{ me: true }` is the
 * account's owner, whose JID and name the store does not keep, and `{}` is a sender the store cannot name.
 */
export type Person =
	| { me: true }
	| {
			jid?: string
			name?: string // the saved name, else the verified business name, else the name the person gave WhatsApp, across both forms of the person
	  }

export interface ChatView {
	id: string // chat_<n>
	jid: string // the form first seen: a phone-number JID or a LID for a person, a group's own JID
	kind: ChatKind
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
	memberCount: number // as of the last group event the service stored
	members?: GroupMember[] // only when the caller asked for the members; absent means not asked, never an empty group
}

export interface ChatDetail extends ChatView {
	altJid: string | null // the other form of a person's JID, once known
	group: GroupView | null // null unless the chat is a group whose details the service has stored
}

/** The details of a media message, never the bytes (media download is PR 10). */
export interface MediaView {
	mime?: string
	name?: string // a document's file name
}

export interface MediaDetail extends MediaView {
	size?: number // bytes
}

/** What a message quotes. `id` is null, and nothing else is given, when the quoted message is not stored (it came before the first sync, or was deleted). */
export interface QuotedView {
	id: string | null
	text?: string // cut at 300 characters with an ellipsis
	isExcerpt?: true // the text was cut; messages.get with `id` has it whole
	from?: Person
}

/** One reaction, named, in `messages.get`. */
export interface ReactionView {
	emoji: string
	by: Person
	time?: IsoTime
}

/** The reactions with one emoji, in a list: how many, and whether the owner is among them. A list names no reactor; `messages.get` does. */
export interface ReactionCount {
	emoji: string
	count: number
	byMe?: true
}

/** What every message view has. A field it does not have is left out: absent means none. */
interface MessageFields {
	id: string // msg_ and about 11 letters; opaque
	chat: string // chat_<n>
	time: IsoTime // when WhatsApp stamped it
	from: Person
	kind: MessageKind
	text?: string // the text, or a media message's caption; absent for a revoked message and for media with no caption
	isExcerpt?: true // the text is longer than a list shows and was cut, marked with an ellipsis at each cut end; messages.get has it whole
	editedAt?: IsoTime // the text shown is an edit
	revokedAt?: IsoTime // the sender deleted it for everyone; the text is gone
	quoted?: QuotedView
}

/** A message in a list. */
export interface MessageView extends MessageFields {
	media?: MediaView
	reactions?: ReactionCount[] // most first; a removed reaction is not counted
}

/** A message away from its chat's page: it says which chat. */
export interface MessageInChat extends MessageView {
	chatName?: string
}

/** One message on its own (`messages.get`), with the details a list leaves out: the whole text, the media size, and who reacted when. */
export interface MessageDetail extends MessageFields {
	chatName?: string
	media?: MediaDetail
	reactions?: ReactionView[] // a removed reaction is not shown
}

/** A search hit: a long text is cut around the first word found rather than from its start. */
export type SearchHit = MessageInChat

export interface ContactView {
	pn: string | null // phone-number JID
	lid: string | null
	name: string | null // as `Person.name`
	chat: string | null // chat_<n> of the person's one-to-one chat, the one with the newest activity when there are two; null when there is none
}

/** A person a search by name found. `matchedName` is the name that matched, present when it is not `name`, the one shown. */
export interface PersonMatch extends ContactView {
	matchedName?: string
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
export interface ChatsFindResult {
	people: PersonMatch[] // a saved-name match first, then by recent activity; one person is one entry
	groups: ChatView[] // group chats whose subject matches, newest activity first
}
export type MessagesListResult = Listed<MessageView> & { chat: ChatView }
export type MessagesSearchResult = Listed<SearchHit>
export type MessagesSinceResult = Listed<MessageInChat>
export type MessagesGetResult = One<MessageDetail>
export type ContactsListResult = Listed<ContactView>

/**
 * Where the account stands, as an agent needs it: whether WhatsApp still delivers to this service, and how fresh the store is (`syncedAt`).
 * It carries no pairing QR or code, no budget and no database size: those are the owner's, on the pages.
 */
export interface AccountStatusResult {
	whatsapp: 'linked' | 'not_linked' | 'pairing' | 'logged_out' // logged_out: WhatsApp removed this device
	ownerAction?: string // when not linked: what to tell the owner, who links it from the pages
	sending: 'on' | 'off' // off: every send is refused, and only the owner turns it on, from the account page
	syncing: boolean
	nextSyncAt: IsoTime | null // null when nothing is scheduled, which is so while the account is not linked
	lastSync: { outcome: SyncOutcome; endedAt?: IsoTime; error?: { code: SyncErrorCode; message: string } } | null // endedAt is absent while a sync runs and for an interrupted one, whose end is not known
}
