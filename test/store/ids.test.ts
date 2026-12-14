import { describe, expect, it } from 'vitest'
import { chatCursor, chatKey, contactCursor, messageCursor, messageIdBase, messageKey, parseChatKey, parseMessageKey, searchCursor, SECOND_SLOT } from '../../src/store/ids'
import type { ChatId, MessageId } from '../../src/store/types'

const chat = (n: number) => n as ChatId
const message = (n: number) => n as MessageId

describe('opaque ids', () => {
	it('round-trips a chat and a message id', () => {
		expect(chatKey(chat(42))).toBe('chat_42')
		expect(parseChatKey('chat_42')).toBe(42)
		expect(messageKey(message(1_765_584_000_000_001))).toBe('msg_1765584000000001')
		expect(parseMessageKey('msg_1765584000000001')).toBe(1_765_584_000_000_001)
	})

	it.each(['chat_', 'chat_0', 'chat_01', 'chat_-1', 'chat_1.5', 'chat_1e3', 'chat_ 1', 'chat_1 ', 'chat_+1', 'msg_1', 'CHAT_1', '1', '', 'chat_9007199254740993', 'chat_12345678901234567'])('refuses %j as a chat id', (key) => {
		expect(parseChatKey(key)).toBeNull()
	})

	it.each(['msg_', 'msg_0', 'msg_x', 'chat_1', 'msg_1_2', 'msg_9007199254740993'])('refuses %j as a message id', (key) => {
		expect(parseMessageKey(key)).toBeNull()
	})
})

describe('message id base', () => {
	it('is the message second times one million', () => {
		expect(messageIdBase(1_765_584_000_999)).toBe(1_765_584_000 * SECOND_SLOT)
		expect(messageIdBase(0)).toBe(0)
	})

	it('is clamped, so a garbage timestamp still gets an id slot that fits', () => {
		const last = messageIdBase(Number.MAX_SAFE_INTEGER)
		expect(messageIdBase(-1)).toBe(0)
		expect(messageIdBase(Number.NaN)).toBe(0)
		expect(messageIdBase(Number.POSITIVE_INFINITY)).toBe(last)
		expect(last + SECOND_SLOT - 1).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER) // the whole last slot is exact
	})

	it('stays below 2^53 until the year 2255 and keeps time order up to then', () => {
		const a = messageIdBase(Date.UTC(2254, 11, 31))
		expect(a).toBeLessThan(messageIdBase(Date.UTC(2255, 5, 1)))
		expect(messageIdBase(Date.UTC(2254, 11, 31, 0, 0, 1))).toBeGreaterThan(a)
	})
})

describe('cursors', () => {
	it('round-trips each kind and keeps the tag text out of the way of a client', () => {
		const c = chatCursor.encode({ lastMessageAt: 1_765_584_000_000, id: chat(7) })
		expect(c).toMatch(/^[A-Za-z0-9_-]+$/)
		expect(chatCursor.decode(c)).toEqual({ lastMessageAt: 1_765_584_000_000, id: 7 })
		expect(chatCursor.decode(chatCursor.encode({ lastMessageAt: 0, id: chat(1) }))).toEqual({ lastMessageAt: 0, id: 1 })
		expect(messageCursor.decode(messageCursor.encode(message(5)))).toBe(5)
		expect(searchCursor.decode(searchCursor.encode(message(5)))).toBe(5)
		expect(contactCursor.decode(contactCursor.encode(9 as never))).toBe(9)
	})

	it('does not take a cursor of another list', () => {
		const m = messageCursor.encode(message(5))
		expect(searchCursor.decode(m)).toBeNull()
		expect(contactCursor.decode(m)).toBeNull()
		expect(chatCursor.decode(m)).toBeNull()
		expect(messageCursor.decode(chatCursor.encode({ lastMessageAt: 1, id: chat(2) }))).toBeNull()
	})

	it.each(['', 'not a cursor', '%%%', btoa('m:-1').replaceAll('=', ''), btoa('m:1.5').replaceAll('=', ''), btoa('m:').replaceAll('=', ''), btoa('m').replaceAll('=', ''), btoa('m:1:2').replaceAll('=', '')])('refuses %j', (text) => {
		expect(messageCursor.decode(text)).toBeNull()
	})

	it('refuses a cursor with the right content in a spelling the service never made', () => {
		const canonical = messageCursor.encode(message(5))
		expect(messageCursor.decode(`${canonical}=`)).toBeNull()
		expect(messageCursor.decode(` ${canonical}`)).toBeNull()
	})
})
