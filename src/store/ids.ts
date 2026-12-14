import type { ChatId, ContactId, MessageId } from './types'

/** One message id per microsecond-sized slot: the message's second times this, plus a counter below it. */
export const SECOND_SLOT = 1_000_000

const POSITIVE_INTEGER = /^[1-9]\d{0,15}$/ // below 2^53, so a JavaScript number holds it exactly

const parseNumber = (text: string): number | null => {
	if (!POSITIVE_INTEGER.test(text)) return null
	const value = Number(text)
	return Number.isSafeInteger(value) ? value : null
}

export const chatKey = (id: ChatId): string => `chat_${id}`
export const parseChatKey = (key: string): ChatId | null => (key.startsWith('chat_') ? (parseNumber(key.slice(5)) as ChatId | null) : null) // the brand only marks where the number came from
export const messageKey = (id: MessageId): string => `msg_${id}`
export const parseMessageKey = (key: string): MessageId | null => (key.startsWith('msg_') ? (parseNumber(key.slice(4)) as MessageId | null) : null)

const MAX_SECOND = Math.floor(Number.MAX_SAFE_INTEGER / SECOND_SLOT) - 1 // the year 2255

/** The first id of the message's second, clamped to the seconds an id can hold, so a garbage timestamp still gets one. */
export const messageIdBase = (tsMs: number): number => Math.min(Math.max(Math.floor(tsMs / 1000) || 0, 0), MAX_SECOND) * SECOND_SLOT // || 0: NaN

// A cursor is the base64url of a tag and the last row's sort key. The tag stops a cursor of one list working on another.
type Tag = 'c' | 'm' | 's' | 'k'

const encodeCursor = (tag: Tag, ...key: number[]): string => Buffer.from([tag, ...key].join(':')).toString('base64url')

const decodeCursor = (tag: Tag, arity: number, text: string): number[] | null => {
	const decoded = Buffer.from(text, 'base64url').toString()
	if (Buffer.from(decoded).toString('base64url') !== text) return null // base64url decoding skips bad characters, so only the canonical spelling passes
	const [found, ...parts] = decoded.split(':')
	if (found !== tag || parts.length !== arity) return null
	const numbers = parts.map((part) => (part === '0' ? 0 : parseNumber(part)))
	return numbers.every((n) => n !== null) ? numbers : null
}

export interface ChatCursor {
	lastMessageAt: number
	id: ChatId
}

export const chatCursor = {
	encode: ({ lastMessageAt, id }: ChatCursor): string => encodeCursor('c', lastMessageAt, id),
	decode(text: string): ChatCursor | null {
		const key = decodeCursor('c', 2, text) as [number, number] | null // decodeCursor checked the arity
		return key === null ? null : { lastMessageAt: key[0], id: key[1] as ChatId }
	},
}

const idCursor = <Id extends number>(tag: Tag) => ({
	encode: (id: Id): string => encodeCursor(tag, id),
	decode(text: string): Id | null {
		const key = decodeCursor(tag, 1, text) as [number] | null // decodeCursor checked the arity
		return key === null ? null : (key[0] as Id)
	},
})

export const messageCursor = idCursor<MessageId>('m')
export const searchCursor = idCursor<MessageId>('s')
export const contactCursor = idCursor<ContactId>('k')
