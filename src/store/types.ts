import type { proto } from 'baileys'

declare const brand: unique symbol
type Brand<T, Name extends string> = T & { readonly [brand]: Name }

/** Row ids are distinct types, so a chat id cannot be passed where a message id goes. */
export type ChatId = Brand<number, 'ChatId'>
export type MessageId = Brand<number, 'MessageId'>
export type ContactId = Brand<number, 'ContactId'>

/** A time in milliseconds since the epoch. Baileys gives message times in seconds, so they reach the store only through `waTimestampMs`. */
export type EpochMs = Brand<number, 'EpochMs'>

export type MessageStatus = proto.WebMessageInfo.Status

export const CHAT_KINDS = ['dm', 'group', 'newsletter', 'broadcast'] as const
export type ChatKind = (typeof CHAT_KINDS)[number]

export const MESSAGE_KINDS = ['text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'contact', 'poll', 'other'] as const
export type MessageKind = (typeof MESSAGE_KINDS)[number]

export type MessageSource = 'live' | 'history'

export interface GroupMeta {
	subject: string
	description: string | null
	owner: string | null
	addressingMode: string | null
	participants: { jid: string; altJid: string | null; admin: 'admin' | 'superadmin' | null }[]
}

export interface ChatRow {
	id: ChatId
	jid: string // the form first seen; never changes
	altJid: string | null // the other form of a one-to-one chat, once known
	kind: ChatKind
	name: string | null
	lastMessageAt: number
	unreadCount: number
	archived: boolean
	pinnedAt: number | null
	mutedUntil: number | null
	groupMeta: GroupMeta | null
	updatedAt: number
}

/** A chat as a search by name reads it: `name` is the chat's own, or else the subject of its stored group details. */
export type ChatName = Pick<ChatRow, 'id' | 'jid' | 'altJid' | 'kind' | 'name' | 'lastMessageAt' | 'unreadCount' | 'archived' | 'pinnedAt'>

/** What a caller may change on a chat. `lastMessageAt` only ever rises; the rest are set as given. */
export type ChatPatch = Partial<Pick<ChatRow, 'name' | 'lastMessageAt' | 'unreadCount' | 'archived' | 'pinnedAt' | 'mutedUntil' | 'groupMeta'>>

export interface MessageRow {
	id: MessageId
	chatId: ChatId
	waId: string
	fromMe: boolean
	senderJid: string | null
	ts: EpochMs
	kind: MessageKind
	text: string | null
	quotedWaId: string | null
	mediaMime: string | null
	mediaSize: number | null
	mediaName: string | null
	status: MessageStatus | null
	reactions: proto.IReaction[] | null
	editedAt: EpochMs | null
	revokedAt: EpochMs | null
	source: MessageSource
}

/** `raw` is not part of `MessageRow`: lists never read it. */
export interface NewMessage {
	chatId: ChatId
	waId: string
	fromMe: boolean
	senderJid?: string | null
	ts: EpochMs
	kind: MessageKind
	text?: string | null
	quotedWaId?: string | null
	mediaMime?: string | null
	mediaSize?: number | null
	mediaName?: string | null
	status?: MessageStatus | null
	editedAt?: EpochMs | null
	source: MessageSource
	raw?: Uint8Array | null
}

export interface ContactRow {
	id: ContactId
	lid: string | null
	pn: string | null
	savedName: string | null
	pushName: string | null
	verifiedName: string | null
	updatedAt: number
}

/** What a caller knows about a contact: its JIDs, most trusted first, and names. A name left out is not touched; a name given as null clears it. */
export type ContactInput = { jids: readonly (string | null | undefined)[] } & Partial<Pick<ContactRow, 'savedName' | 'pushName' | 'verifiedName'>>

/** A page of a list; `nextCursor` is null on the last page. */
export interface Page<T> {
	items: T[]
	nextCursor: string | null
}

/** `split` is true when the JIDs given matched two rows, which are never merged: the row of the first JID that matches wins and nothing is filled. */
export interface Resolved<T> {
	row: T
	created: boolean
	split: boolean
}

/** What a fill-only write did: `changed` when it filled a missing JID form; `split` as in `Resolved`. */
export interface Filled<T> {
	row: T
	changed: boolean
	split: boolean
}
