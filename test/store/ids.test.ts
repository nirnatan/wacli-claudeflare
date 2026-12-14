import { describe, expect, it } from 'vitest'
import { ms } from './helpers'
import { proto } from 'baileys'
import { chatCursor, FUTURE_MARGIN_MS, chatKey, contactCursor, messageCursor, messageIdBase, messageIdFrom, messageKey, parseChatKey, parseMessageKey, searchCursor, SECOND_SLOT, sinceCursor, waTimestampMs } from '../../src/store/ids'
import type { ChatId, MessageId } from '../../src/store/types'

const chat = (n: number) => n as ChatId
const message = (n: number) => n as MessageId

describe('opaque ids', () => {
	it('round-trips a chat and a message id', () => {
		expect(chatKey(chat(42))).toBe('chat_42')
		expect(parseChatKey('chat_42')).toBe(42)
		expect(messageKey(message(1_765_584_000_000_001))).toBe('msg_mnetxydfjoz')
		expect(parseMessageKey('msg_mnetxydfjoz')).toBe(1_765_584_000_000_001)
		expect(messageKey(message(1))).toBe('msg_b')
		expect(messageKey(message(26))).toBe('msg_ba')
		expect(parseMessageKey('msg_cluyitphillf')).toBe(Number.MAX_SAFE_INTEGER)
	})

	it('writes no decimal digit in any message key a stored message can have, so no logged path holds a run of 7', () => {
		const first = messageIdBase(ms(Date.UTC(2009, 0, 1))) // before WhatsApp's first message
		const last = messageIdBase(ms(Number.MAX_SAFE_INTEGER)) + SECOND_SLOT - 1 // the clamped last second, with its last counter
		let seed = 1
		const random = () => (seed = (Math.imul(seed, 48271) >>> 0) % 2_147_483_647) / 2_147_483_647
		const ids = [first, first + 1, last, last - 1, ...Array.from({ length: 100_000 }, () => first + Math.floor(random() * (last - first)))]
		for (const id of ids) {
			const key = messageKey(message(id))
			expect(key).toMatch(/^msg_[b-z][a-z]{10,11}$/)
			expect(parseMessageKey(key)).toBe(id)
		}
	})

	it.each(['chat_', 'chat_0', 'chat_01', 'chat_-1', 'chat_1.5', 'chat_1e3', 'chat_ 1', 'chat_1 ', 'chat_+1', 'msg_1', 'CHAT_1', '1', '', 'chat_9007199254740993', 'chat_12345678901234567'])('refuses %j as a chat id', (key) => {
		expect(parseChatKey(key)).toBeNull()
	})

	it.each(['msg_', 'msg_a', 'msg_amnetxydfjoz', 'msg_MNETXYDFJOZ', 'msg_Mnetxydfjoz', 'msg_-b', 'msg_+b', 'msg_ b', 'msg_b ', 'msg_b_c', 'msg_1765584000000001', 'msg_1', 'msg_cluyitphillg', 'msg_bbbbbbbbbbbbb', 'msg_é', 'chat_1', 'MSG_b', 'b'])('refuses %j as a message id', (key) => {
		expect(parseMessageKey(key)).toBeNull()
	})
})

const RECEIVED = 1_765_584_100_000 // a time just after the messages below

describe('waTimestampMs', () => {
	it('turns Baileys\' seconds, a number or a Long, into milliseconds', () => {
		expect(waTimestampMs(1_765_584_000, RECEIVED)).toBe(1_765_584_000_000)
		expect(waTimestampMs(proto.WebMessageInfo.fromObject({ messageTimestamp: '1765584000' }).messageTimestamp, RECEIVED)).toBe(1_765_584_000_000)
	})

	it('reads a plain { low, high, unsigned } object, which has no toNumber of its own', () => {
		expect(waTimestampMs({ low: 1_765_584_000, high: 0, unsigned: false } as never, RECEIVED)).toBe(1_765_584_000_000)
		expect(waTimestampMs({ low: -5, high: -1, unsigned: false } as never, 77)).toBe(77) // a negative time is no time
	})

	it('cuts a time in the future back to the receive time plus the margin, so it cannot sort first for good', () => {
		const receivedAt = RECEIVED
		expect(waTimestampMs(1_765_584_000_000, receivedAt)).toBe(receivedAt + FUTURE_MARGIN_MS) // milliseconds read as seconds: the year 55840
		expect(waTimestampMs(Number.POSITIVE_INFINITY, receivedAt)).toBe(receivedAt + FUTURE_MARGIN_MS)
		expect(waTimestampMs(proto.WebMessageInfo.fromObject({ messageTimestamp: '1765584000000' }).messageTimestamp, receivedAt)).toBe(receivedAt + FUTURE_MARGIN_MS)
		expect(waTimestampMs(1_765_584_000 + 600, receivedAt)).toBe(1_765_584_600_000) // ten minutes ahead is inside the margin
	})

	it('uses the receive time when the message carries no time', () => {
		for (const none of [null, undefined, 0, Number.NaN]) expect(waTimestampMs(none, 1_765_584_000_123)).toBe(1_765_584_000_123)
	})
})

describe('message id base', () => {
	it('is the message second times one million', () => {
		expect(messageIdBase(ms(1_765_584_000_999))).toBe(1_765_584_000 * SECOND_SLOT)
		expect(messageIdBase(ms(0))).toBe(0)
	})

	it('is clamped, so a garbage timestamp still gets an id slot that fits', () => {
		const last = messageIdBase(ms(Number.MAX_SAFE_INTEGER))
		expect(messageIdBase(ms(-1))).toBe(0)
		expect(messageIdBase(ms(Number.NaN))).toBe(0)
		expect(messageIdBase(ms(Number.POSITIVE_INFINITY))).toBe(last)
		expect(last + SECOND_SLOT - 1).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER) // the whole last slot is exact
	})

	it('stays below 2^53 until the year 2255 and keeps time order up to then', () => {
		const a = messageIdBase(ms(Date.UTC(2254, 11, 31)))
		expect(a).toBeLessThan(messageIdBase(ms(Date.UTC(2255, 5, 1))))
		expect(messageIdBase(ms(Date.UTC(2254, 11, 31, 0, 0, 1)))).toBeGreaterThan(a)
	})
})

describe('message id from a time', () => {
	it('is the slot of the first whole second at or after the time, since WhatsApp stamps whole seconds', () => {
		const second = 1_765_584_000
		expect(messageIdFrom(second * 1000)).toBe(second * SECOND_SLOT) // a message at that very second is in
		expect(messageIdFrom(second * 1000 - 1)).toBe(second * SECOND_SLOT)
		expect(messageIdFrom(second * 1000 + 1)).toBe((second + 1) * SECOND_SLOT) // one millisecond later it is out
		expect(messageIdFrom(second * 1000 + 999)).toBe((second + 1) * SECOND_SLOT)
	})

	it('is clamped like the base, so any time a caller can write still gives an id that fits', () => {
		expect(messageIdFrom(-5_000)).toBe(0)
		expect(messageIdFrom(Number.NaN)).toBe(0)
		expect(messageIdFrom(8.64e15)).toBe(messageIdBase(ms(Number.MAX_SAFE_INTEGER)))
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
		expect(sinceCursor.decode(sinceCursor.encode(message(5)))).toBe(5)
	})

	it('does not take a cursor of another list', () => {
		const m = messageCursor.encode(message(5))
		expect(searchCursor.decode(m)).toBeNull()
		expect(contactCursor.decode(m)).toBeNull()
		expect(chatCursor.decode(m)).toBeNull()
		expect(sinceCursor.decode(m)).toBeNull()
		expect(messageCursor.decode(sinceCursor.encode(message(5)))).toBeNull()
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
