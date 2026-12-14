import { toNumber } from 'baileys'
import type { proto } from 'baileys'
import type { ChatId, ContactId, EpochMs, MessageId, Page } from './types'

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
/**
 * A message id written in base 26 with the letters a to z (a is 0), so `msg_` and 11 letters for any message since 2009. Letters, not
 * digits: a decimal id is 16 digits that a model miscopies or does arithmetic on, and a logged URL path must hold no run of 7 digits.
 */
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'

const toLetters = (n: number): string => (n < 26 ? '' : toLetters(Math.floor(n / 26))) + LETTERS[n % 26]

export const messageKey = (id: MessageId): string => `msg_${toLetters(id)}`

export const parseMessageKey = (key: string): MessageId | null => {
	const letters = /^msg_([b-z][a-z]{0,11})$/.exec(key)?.[1] // a leading a is a leading zero
	let id = 0
	for (const letter of letters ?? '') id = id * 26 + LETTERS.indexOf(letter)
	return Number.isSafeInteger(id) && id > 0 ? (id as MessageId) : null // the brand only marks where the number came from
}

const MAX_SECOND = Math.floor(Number.MAX_SAFE_INTEGER / SECOND_SLOT) - 1 // the year 2255

/** Baileys' `toNumber` for a value of any `Long` class: its parameter names one class, and proto's is another, which oxlint refuses to pass. */
export const numberOf = (time: unknown): number => toNumber(time as Parameters<typeof toNumber>[0])

/** How far ahead of the receive time a message time may be before it is cut back: a time already in milliseconds read as seconds would be the year 55840. */
export const FUTURE_MARGIN_MS = 60 * 60 * 1000

/** A Baileys timestamp, in seconds (a number, a `Long` or a plain `{ low, high }`), as the store's milliseconds, at most `receivedAt` (ms) plus a margin; `receivedAt` when the message carries none. */
export const waTimestampMs = (seconds: proto.IWebMessageInfo['messageTimestamp'], receivedAt: number): EpochMs => {
	const value = numberOf(seconds)
	return (value > 0 ? Math.min(value * 1000, receivedAt + FUTURE_MARGIN_MS) : receivedAt) as EpochMs
}

/** The first id of the message's second, clamped to the seconds an id can hold, so a garbage timestamp still gets one. */
export const messageIdBase = (tsMs: EpochMs): number => Math.min(Math.max(Math.floor(tsMs / 1000) || 0, 0), MAX_SECOND) * SECOND_SLOT // || 0: NaN

/** The first id a message stamped at or after `sinceMs` can have: the next whole second's slot, because WhatsApp stamps whole seconds and a message at 09:30:00 is not at or after 09:30:00.500. */
export const messageIdFrom = (sinceMs: number): number => Math.min(Math.max(Math.ceil(sinceMs / 1000) || 0, 0), MAX_SECOND) * SECOND_SLOT

// A cursor is the base64url of a tag and the last row's sort key. The tag stops a cursor of one list working on another.
type Tag = 'c' | 'm' | 's' | 'k' | 'i'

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
	decode: (text: string): ChatCursor | null => {
		const key = decodeCursor('c', 2, text) as [number, number] | null // decodeCursor checked the arity
		return key === null ? null : { lastMessageAt: key[0], id: key[1] as ChatId }
	},
}

const idCursor = <Id extends number>(tag: Tag) => ({
	encode: (id: Id): string => encodeCursor(tag, id),
	decode: (text: string): Id | null => {
		const key = decodeCursor(tag, 1, text) as [number] | null // decodeCursor checked the arity
		return key === null ? null : (key[0] as Id)
	},
})

export const messageCursor = idCursor<MessageId>('m')
export const searchCursor = idCursor<MessageId>('s')
export const contactCursor = idCursor<ContactId>('k')
export const sinceCursor = idCursor<MessageId>('i')

export const MAX_PAGE_SIZE = 200

/** A caller's page size as an integer from 1 to `MAX_PAGE_SIZE`; SQLite would read every row for a negative LIMIT and refuse a fraction. */
export const pageSize = (limit: number): number => Math.min(Math.max(Math.trunc(limit) || 1, 1), MAX_PAGE_SIZE)

/** The page from `limit + 1` rows read: the extra row only says that a next page exists. */
export const toPage = <T>(rows: T[], limit: number, cursorOf: (last: T) => string): Page<T> => {
	const items = rows.slice(0, limit)
	const last = items.at(-1)
	return { items, nextCursor: rows.length > limit && last !== undefined ? cursorOf(last) : null }
}
