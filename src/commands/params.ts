import * as v from 'valibot'
import { MAX_PAGE_SIZE, parseChatKey, parseMessageKey } from '../store/ids'
import type { ChatId, MessageId } from '../store/types'
import { CommandError } from './define'

const LIMIT_MESSAGE = `limit must be a whole number from 1 to ${MAX_PAGE_SIZE}`

/** A page size, rejected outside its range rather than clamped, so a caller that asked for 500 learns it got 200. */
const limitOf = (fallback: number) =>
	v.optional(v.pipe(v.number(LIMIT_MESSAGE), v.integer(LIMIT_MESSAGE), v.minValue(1, LIMIT_MESSAGE), v.maxValue(MAX_PAGE_SIZE, LIMIT_MESSAGE), v.description(`How many items to return, 1 to ${MAX_PAGE_SIZE}; ${fallback} when left out.`)), fallback)

export const limit = limitOf(50)
export const messageLimit = limitOf(20) // a page of messages holds texts of up to 2,000 characters each

export const cursor = v.optional(v.pipe(v.string('cursor must be a string'), v.description('The `nextCursor` of the previous page of the same call, to read the next page; leave out for the first page.')))

/** An opaque id as a client sends it. Whether it names anything is the command's answer, `not_found`, so a malformed id and an unknown one look alike. */
export const idText = (name: string, what: string) => v.pipe(v.string(`${name} must be a string`), v.description(what))

/** What a command says when a caller names something this service never made or no longer has, and where a valid one comes from, in words that hold for REST, the CLI and MCP alike. The message never quotes the input. */
export const notFound = (what: 'chat' | 'message' | 'page'): never => {
	throw new CommandError('not_found', `there is no such ${what}: ${SOURCE[what]}`)
}

const SOURCE = {
	chat: 'take the id from a chat list or a search result',
	message: 'take the id from a message list, a search result or the inbox',
	page: 'take the cursor from the nextCursor of the previous page of the same list',
} as const

export const chatIdOf = (key: string): ChatId => parseChatKey(key) ?? notFound('chat')
export const messageIdOf = (key: string): MessageId => parseMessageKey(key) ?? notFound('message')

const MAX_CURSOR_LENGTH = 128 // a real cursor is under 40 characters

/** The position a cursor stands for, or null for the first page. A cursor this list did not make is `not_found`, whether it came from another list or from nowhere. */
export function positionOf<Position>(text: string | undefined, decode: (text: string) => Position | null): Position | null {
	if (text === undefined) return null
	const position = text.length <= MAX_CURSOR_LENGTH ? decode(text) : null
	return position ?? notFound('page')
}
