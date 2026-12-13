// Mirrors wacli's internal/store/types.go and the params structs of the ported files.
// Property names are tsName (test/store/normalize.ts) of Go's field names: ChatJID is chatJID, JID is jid.
// time.Time is Date, null for Go's zero time; *time.Time is Date | null; []byte is Uint8Array | null.

export type Chat = {
	jid: string
	kind: string
	name: string
	lastMessageTS: Date | null
	archived: boolean
	pinned: boolean
	mutedUntil: number
	unread: boolean
	unreadCount: number
}

export type Group = {
	jid: string
	name: string
	ownerJID: string
	isParent: boolean
	linkedParentJID: string
	createdAt: Date | null
	leftAt: Date | null
	updatedAt: Date | null
}

export type GroupParticipant = {
	label: string | null
	labelUpdatedAt: number | null
	groupJID: string
	userJID: string
	role: string
	updatedAt: Date | null
}

export type Button = {
	type: string
	displayText: string
	id: string
	url: string
	phoneNumber: string
	description: string
	responseType: string
	index: number
}

export type MessageDiagnostic = {
	kind: string
	detail: string
	observedAt: number
}

export type Message = {
	diagnostic: MessageDiagnostic | null
	mentionedJIDs: string[] | null
	chatJID: string
	chatName: string
	msgID: string
	senderJID: string
	senderName: string
	timestamp: Date | null
	fromMe: boolean
	text: string
	displayText: string
	quotedMsgID: string
	quotedSenderJID: string
	buttons: Button[] | null
	isForwarded: boolean
	forwardingScore: number
	reactionToID: string
	reactionEmoji: string
	mediaType: string
	mediaCaption: string
	filename: string
	mimeType: string
	directPath: string
	localPath: string
	downloadedAt: Date | null
	starred: boolean
	starredAt: Date | null
	edited: boolean
	revoked: boolean
	deletedForMe: boolean
	deletedAt: Date | null
	deletionReason: string
	payloadPurgedAt: Date | null
	deliveredTo: number
	readBy: number
	snippet: string
	quotedSenderName: string
	quotedText: string
}

export type MessageInfo = {
	chatJID: string
	msgID: string
	timestamp: Date | null
	fromMe: boolean
	senderJID: string
	senderName: string
}

export type Contact = {
	jid: string
	phone: string
	name: string
	alias: string
	systemName: string
	tags: string[] | null
	updatedAt: Date | null
}

export type ContactActionName = {
	jid: string
	phone: string
	fullName: string
	firstName: string
}

// --- params structs ---
// Each is the whole Go struct with its zero value beside it. Functions take Params<T, identity fields> and call
// withZero once, so an omitted field is Go's zero value: null for a nil pointer, a nil slice and the zero time.

/** A Go params struct as callers pass it: the named identity fields, and any of the rest. */
export type Params<T, Required extends keyof T = never> = Pick<T, Required> & Partial<T>

export type ChatListFilter = {
	query: string
	limit: number
	archived: boolean | null
	pinned: boolean | null
	muted: boolean | null
	unread: boolean | null
}

export const ZERO_CHAT_LIST_FILTER: ChatListFilter = { query: '', limit: 0, archived: null, pinned: null, muted: null, unread: null }

export type UpsertMessageParams = {
	mentionedJIDs: string[] | null
	archiveIncoming: boolean
	archiveObservedMS: number
	archiveSettingObservedMS: number
	chatJID: string
	chatName: string
	msgID: string
	senderJID: string
	senderName: string
	timestamp: Date | null
	fromMe: boolean
	text: string
	displayText: string
	quotedMsgID: string
	quotedSenderJID: string
	buttons: Partial<Button>[] | null
	isForwarded: boolean
	forwardingScore: number
	reactionToID: string
	reactionEmoji: string
	mediaType: string
	mediaCaption: string
	filename: string
	mimeType: string
	directPath: string
	mediaKey: Uint8Array | null
	fileSHA256: Uint8Array | null
	fileEncSHA256: Uint8Array | null
	fileLength: number
	edited: boolean
	revoked: boolean
	deletedForMe: boolean
	deletedAt: Date | null
	deletionReason: string
	skipOwnReadMark: boolean
}

export const ZERO_UPSERT_MESSAGE_PARAMS: UpsertMessageParams = {
	mentionedJIDs: null,
	archiveIncoming: false,
	archiveObservedMS: 0,
	archiveSettingObservedMS: 0,
	chatJID: '',
	chatName: '',
	msgID: '',
	senderJID: '',
	senderName: '',
	timestamp: null,
	fromMe: false,
	text: '',
	displayText: '',
	quotedMsgID: '',
	quotedSenderJID: '',
	buttons: null,
	isForwarded: false,
	forwardingScore: 0,
	reactionToID: '',
	reactionEmoji: '',
	mediaType: '',
	mediaCaption: '',
	filename: '',
	mimeType: '',
	directPath: '',
	mediaKey: null,
	fileSHA256: null,
	fileEncSHA256: null,
	fileLength: 0,
	edited: false,
	revoked: false,
	deletedForMe: false,
	deletedAt: null,
	deletionReason: '',
	skipOwnReadMark: false,
}

export type ListMessagesParams = {
	chatJID: string
	chatJIDs: string[] | null
	senderJID: string
	limit: number
	before: Date | null
	after: Date | null
	fromMe: boolean | null
	asc: boolean
	forwarded: boolean
	starred: boolean
}

export const ZERO_LIST_MESSAGES_PARAMS: ListMessagesParams = {
	chatJID: '',
	chatJIDs: null,
	senderJID: '',
	limit: 0,
	before: null,
	after: null,
	fromMe: null,
	asc: false,
	forwarded: false,
	starred: false,
}

export type SearchMessagesParams = {
	query: string
	chatJID: string
	chatJIDs: string[] | null
	from: string
	limit: number
	before: Date | null
	after: Date | null
	hasMedia: boolean
	type: string
	forwarded: boolean
	starred: boolean
}

export const ZERO_SEARCH_MESSAGES_PARAMS: SearchMessagesParams = {
	query: '',
	chatJID: '',
	chatJIDs: null,
	from: '',
	limit: 0,
	before: null,
	after: null,
	hasMedia: false,
	type: '',
	forwarded: false,
	starred: false,
}

export type SetStarredParams = {
	chatJID: string
	msgID: string
	senderJID: string
	fromMe: boolean
	starred: boolean
	starredAt: Date | null
}

export const ZERO_SET_STARRED_PARAMS: SetStarredParams = { chatJID: '', msgID: '', senderJID: '', fromMe: false, starred: false, starredAt: null }

export type ListStarredMessagesParams = {
	chatJID: string
	chatJIDs: string[] | null
	limit: number
	before: Date | null
	after: Date | null
	asc: boolean
}

export const ZERO_LIST_STARRED_MESSAGES_PARAMS: ListStarredMessagesParams = { chatJID: '', chatJIDs: null, limit: 0, before: null, after: null, asc: false }
