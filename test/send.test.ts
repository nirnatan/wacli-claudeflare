import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteKey, insertKey, rotateKeySecret, setKeySend } from '../src/api-key'
import { SEND_LIMITS, countSend, listChat } from '../src/send-policy'
import { PAGES_CALLER, SEND_KEY_SCOPES } from '../src/scopes'
import type { SendMode } from '../src/scopes'
import type { Sql } from '../src/db/sql'
import { ensureChat } from '../src/store/chats'
import { chatKey } from '../src/store/ids'
import { getMessageByKey } from '../src/store/messages'
import { findChat } from '../src/store/chats'
import { DEFAULT_ACCOUNT } from '../src/account-name'
import { MAX_QUEUE_WAIT_MS } from '../src/commands/send'
import { SEND_ECHO_POLL_MS, SEND_ECHO_POLLS, SEND_TIMEOUT_MS } from '../src/wa/sender'
import { storedMessage } from '../src/wa/stored-message'
import { captureLogs, flush } from './helpers'
import { ANN, BOB, GROUP, message } from './fixtures/events'
import { inAccount, openQueue, settle, startRun } from './sync-helpers'
import type { Harness } from './sync-helpers'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

const ECHO = SEND_ECHO_POLLS * SEND_ECHO_POLL_MS + 100 // what a send may spend waiting for its own message to be emitted
const caller = (keyId: number | null, scopes = SEND_KEY_SCOPES) => ({ scopes, keyId })
const SENDING_OFF = 'sending is turned off, so this service cannot do this on WhatsApp; only the owner can turn it on, from the account page'
const NEWSLETTER = '120363999999999999@newsletter'
const STATUS = 'status@broadcast'
const BOT = '13135550002@bot'
const GROUP_OF_TEN = '120363000000000010@g.us'

interface World {
	keys: Record<'a' | 'b' | 'any' | 'none', number>
	chats: Record<'ann' | 'bob' | 'group' | 'newsletter' | 'status' | 'bot' | 'big', { id: string; jid: string }>
}

/** Four keys (A lists Ann, B lists Bob, one sends to any chat, one cannot send) and six chats. */
const seedWorld = (sql: Sql): World => {
	const make = (name: string, send: SendMode) => insertKey(sql, { name, hash: `hash-${name}`, createdAt: 1, send })
	const keys = { a: make('a', 'listed'), b: make('b', 'listed'), any: make('any', 'any'), none: make('none', 'none') }
	const chat = (jid: string) => {
		const { row } = ensureChat(sql, [jid], 1)
		return { id: chatKey(row.id), jid: row.jid }
	}
	const chats = { ann: chat(ANN), bob: chat(BOB), group: chat(GROUP), newsletter: chat(NEWSLETTER), status: chat(STATUS), bot: chat(BOT), big: chat(GROUP_OF_TEN) }
	listChat(sql, keys.a, ensureChat(sql, [ANN], 1).row)
	listChat(sql, keys.b, ensureChat(sql, [BOB], 1).row)
	return { keys, chats }
}

const withWorld = <T>(name: string, body: (h: Harness, world: World) => Promise<T>, sending = true) => {
	let world: World | undefined
	return inAccount(
		name,
		(h) => {
			Object.assign(h.account, { name: DEFAULT_ACCOUNT }) // keys live in the default account's object, and the send refuses any other by its name
			return body(h, world as World)
		},
		{ sending, seed: (sql) => void (world = seedWorld(sql)) },
	)
}

/** The send as the gateway makes it: scopes of a key that sends, and the id of the key it matched. The socket is opened and the linger passes. */
async function sendAs(h: Harness, keyId: number | null, params: Record<string, unknown>, scopes = SEND_KEY_SCOPES) {
	const pending = h.account.execute('messages.send', params, caller(keyId, scopes))
	await flush()
	h.wa.sockets.at(-1)?.open()
	await flush()
	await settle(ECHO)
	return pending
}

const to = (chat: { id: string; jid: string }, text = 'on my way') => ({ chat: chat.id, jid: chat.jid, text })

describe('who may send, and to which chats', () => {
	it('sends to a chat on the key\'s list, once, and stores the message as the owner\'s own', () =>
		withWorld('send-listed', async (h, w) => {
			const lines = captureLogs()
			const result = await sendAs(h, w.keys.a, to(w.chats.ann))
			expect(result).toEqual({ ok: true, value: { sent: true, chat: w.chats.ann.id, message: expect.stringMatching(/^msg_[b-z][a-z]+$/) } })
			expect(h.wa.last.sent).toEqual([{ jid: ANN, text: 'on my way', messageId: expect.any(String) }])
			const row = getMessageByKey(h.sql, findChat(h.sql, [ANN])!.row.id, h.wa.last.sent[0]!.messageId)
			expect(row).toMatchObject({ fromMe: true, text: 'on my way', kind: 'text' })
			expect(h.wa.last.calls).toContain('end')
			const text = JSON.stringify(lines)
			expect(text).not.toContain('on my way')
			expect(text).not.toContain(ANN.split('@')[0]!)
			expect(lines.filter((line) => line.kind === 'command' && line.name === 'messages.send')).toEqual([expect.objectContaining({ outcome: 'ok', durationMs: expect.any(Number) })])
			expect(lines.filter((line) => line.kind === 'connect').map((line) => line.openedBy)).toEqual(['send'])
		}))

	it('refuses a chat outside a listed key\'s list, and opens no connection', () =>
		withWorld('send-unlisted', async (h, w) => {
			const result = await sendAs(h, w.keys.a, to(w.chats.bob))
			expect(result).toEqual({ ok: false, code: 'forbidden', error: 'this key may not send to that chat; the owner adds chats to its list on the account page' })
			expect(h.wa.sockets).toHaveLength(0)
		}))

	it('keeps each key to its own list: key B cannot use key A\'s chat, and key A cannot use key B\'s', () =>
		withWorld('send-binding', async (h, w) => {
			expect(await sendAs(h, w.keys.b, to(w.chats.ann))).toMatchObject({ ok: false, code: 'forbidden' })
			expect(await sendAs(h, w.keys.a, to(w.chats.bob))).toMatchObject({ ok: false, code: 'forbidden' })
			expect(h.wa.sockets).toHaveLength(0)
			expect(await sendAs(h, w.keys.b, to(w.chats.bob))).toMatchObject({ ok: true })
		}))

	it('lets a key that sends to any chat send to a chat no list holds, and a listed key still cannot', () =>
		withWorld('send-any', async (h, w) => {
			expect(await sendAs(h, w.keys.any, to(w.chats.group))).toMatchObject({ ok: true })
			expect(h.wa.last.sent.map((each) => each.jid)).toEqual([GROUP])
			expect(await sendAs(h, w.keys.a, to(w.chats.group))).toMatchObject({ ok: false, code: 'forbidden' })
		}))

	it('refuses a key that cannot send, a caller that is no generated key, and a scope that lacks send', () =>
		withWorld('send-none', async (h, w) => {
			expect(await sendAs(h, w.keys.none, to(w.chats.ann))).toEqual({ ok: false, code: 'forbidden', error: 'this key cannot send; the owner can allow it on the account page' })
			expect(await sendAs(h, null, to(w.chats.ann))).toEqual({ ok: false, code: 'forbidden', error: 'only a generated API key that the owner made able to send can send' })
			expect(await sendAs(h, w.keys.a, to(w.chats.ann), ['read', 'sync'])).toEqual({ ok: false, code: 'forbidden', error: 'this token cannot send' })
			expect(await sendAs(h, 9999, to(w.chats.ann))).toMatchObject({ ok: false, code: 'forbidden' }) // a key that was revoked after the gateway cached it
			expect(h.wa.sockets).toHaveLength(0)
		}))

	it('reads what the key may do from the account, not from the gateway\'s cache: a key narrowed to nothing is refused at once', () =>
		withWorld('send-narrowed', async (h, w) => {
			expect(setKeySend(h.account.sql, w.keys.any, 'none')).toBe(true)
			expect(await sendAs(h, w.keys.any, to(w.chats.ann))).toMatchObject({ ok: false, code: 'forbidden' })
			expect(h.wa.sockets).toHaveLength(0)
		}))

	it('sends only to a person or a group, never to a newsletter, a status or a bot', () =>
		withWorld('send-kinds', async (h, w) => {
			for (const chat of [w.chats.newsletter, w.chats.status, w.chats.bot]) expect(await sendAs(h, w.keys.any, to(chat))).toEqual({ ok: false, code: 'params', error: 'only a person or a group can be sent to' })
			expect(h.wa.sockets).toHaveLength(0)
		}))
})

describe('the chat id and its JID', () => {
	it('refuses an id and a jid that are not the same chat, and quotes neither', () =>
		withWorld('send-mismatch', async (h, w) => {
			const result = await sendAs(h, w.keys.any, { chat: w.chats.ann.id, jid: w.chats.bob.jid, text: 'hi' })
			expect(result).toEqual({ ok: false, code: 'params', error: 'the chat id and the jid do not belong to the same chat; ids can be reused, so take both from the same chats_get answer' })
			expect(JSON.stringify(result)).not.toContain('1555')
			expect(await sendAs(h, w.keys.any, { chat: w.chats.ann.id, jid: '   ', text: 'hi' })).toMatchObject({ ok: false, code: 'params' })
			expect(h.wa.sockets).toHaveLength(0)
		}))

	it('refuses an id that a chat deleted and made again now holds under another JID: ids are reused', () =>
		withWorld('send-reused', async (h, w) => {
			h.account.sql.run('DELETE FROM chats WHERE jid = ?', GROUP_OF_TEN)
			const { row } = ensureChat(h.account.sql, ['120363000000000011@g.us'], 2)
			expect(chatKey(row.id)).toBe(w.chats.big.id) // the newest id was freed and taken again
			expect(await sendAs(h, w.keys.any, { chat: w.chats.big.id, jid: w.chats.big.jid, text: 'hi' })).toMatchObject({ ok: false, code: 'params' })
			expect(h.wa.sockets).toHaveLength(0)
		}))

	it('takes either form of a person: the chat\'s other JID matches too, and the list holds both', () =>
		withWorld('send-alt', async (h, w) => {
			const lid = '24680135792468@lid'
			const chat = ensureChat(h.account.sql, [lid, '15550004444@s.whatsapp.net'], 3).row
			listChat(h.account.sql, w.keys.a, chat)
			for (const jid of [chat.jid, chat.altJid!]) expect(await sendAs(h, w.keys.a, { chat: chatKey(chat.id), jid, text: 'hi' })).toMatchObject({ ok: true })
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid))).toEqual([chat.jid, chat.jid]) // always the chat's own JID, whichever form was echoed
		}))

	it('refuses an unknown chat and parameters that are not text', () =>
		withWorld('send-params', async (h, w) => {
			expect(await sendAs(h, w.keys.any, { chat: 'chat_999999', jid: ANN, text: 'hi' })).toMatchObject({ ok: false, code: 'not_found' })
			expect(await sendAs(h, w.keys.any, { chat: w.chats.ann.id, jid: ANN, text: '  ' })).toEqual({ ok: false, code: 'params', error: 'text must not be empty' })
			expect(await sendAs(h, w.keys.any, { chat: w.chats.ann.id, jid: ANN, text: 'x'.repeat(4_097) })).toEqual({ ok: false, code: 'params', error: 'text must be at most 4096 characters' })
			expect(h.wa.sockets).toHaveLength(0)
		}))
})

describe('the rate bound', () => {
	it('lets one key send 20 an hour: the 21st is a budget refusal that says when to retry, and nothing is sent', () =>
		withWorld('send-hour', async (h, w) => {
			const now = Date.now()
			for (let i = 0; i < SEND_LIMITS.perKeyPerHour; i++) h.account.sql.run('INSERT INTO send_log (key_id, at, wa_id) VALUES (?, ?, ?)', w.keys.any, now - 60_000 * (i + 1) + 1_000, `H${i}`)
			const result = await sendAs(h, w.keys.any, to(w.chats.ann))
			expect(result).toEqual({ ok: false, code: 'budget', error: 'the limit of 20 sends an hour for this key is reached, so nothing was sent', retryAfterSeconds: expect.any(Number) })
			expect((result as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(2_390) // the oldest of the twenty is 20 minutes old: it leaves the hour in 40
			expect((result as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(2_401)
			expect(h.wa.sockets).toHaveLength(0)
			expect(await sendAs(h, w.keys.a, to(w.chats.ann))).toMatchObject({ ok: true }) // another key has its own hour
		}))

	it('lets all keys together send 100 a day', () =>
		withWorld('send-day', async (h, w) => {
			const now = Date.now()
			for (let i = 0; i < SEND_LIMITS.perDay; i++) h.account.sql.run('INSERT INTO send_log (key_id, at, wa_id) VALUES (?, ?, ?)', 1000 + (i % 10), now - 2 * 3_600_000 - i * 1_000, `D${i}`) // 10 other keys, outside the hour
			const result = await sendAs(h, w.keys.any, to(w.chats.ann))
			expect(result).toMatchObject({ ok: false, code: 'budget', error: 'the limit of 100 sends a day for all keys is reached, so nothing was sent' })
			expect(h.wa.sockets).toHaveLength(0)
		}))

	it('counts a send that fails, so a loop of failures is bounded too, and forgets what is older than a day', () =>
		withWorld('send-failures', async (h, w) => {
			const rows = () => h.account.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM send_log')[0]!.n
			h.account.sql.run('INSERT INTO send_log (key_id, at, wa_id) VALUES (?, ?, ?)', w.keys.any, Date.now() - 25 * 3_600_000, 'OLD')
			const first = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			h.wa.last.sendFailures = ['after']
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await first).toMatchObject({ ok: false, code: 'upstream' })
			expect(rows()).toBe(1) // the old row is gone, the failed send is counted
		}))

	it('is a function of the clock: the oldest send leaves the window, and nothing is written for a refusal', () =>
		withWorld('send-window', async (h, w) => {
			const sql = h.account.sql
			const t = 1_800_000_000_000
			for (let i = 0; i < 20; i++) expect(countSend(sql, w.keys.any, t + i * 1_000, `W${i}`)).toEqual({ ok: true })
			const before = sql.counts.written
			expect(countSend(sql, w.keys.any, t + 30_000, 'X')).toEqual({ ok: false, which: 'hour', retryAfterSeconds: 3570 })
			expect(sql.counts.written).toBe(before) // not even the prune wrote: nothing was old
			expect(countSend(sql, w.keys.any, t + 3_600_001, 'Y')).toEqual({ ok: true }) // the first send is an hour old
		}))
})

describe('the service mode', () => {
	it('refuses in read-only mode, before the parameters are read, and opens no connection', () =>
		withWorld(
			'send-readonly',
			async (h, w) => {
				expect(await sendAs(h, w.keys.any, to(w.chats.ann))).toEqual({ ok: false, code: 'forbidden', error: expect.stringContaining('sending is turned off') })
				expect(await sendAs(h, w.keys.any, {})).toMatchObject({ ok: false, code: 'forbidden' })
				expect(h.wa.sockets).toHaveLength(0)
			},
			false,
		))
})

describe('what is sent when something fails', () => {
	it('says nothing was sent, and does not retry, when the call fails before a frame is written', () =>
		withWorld('send-before', async (h, w) => {
			const pending = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			h.wa.last.sendFailures = ['before', 'before']
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await pending).toEqual({ ok: false, code: 'upstream', error: 'could not reach WhatsApp, so nothing was sent; try again shortly' })
			expect(h.wa.last.sendAttempts).toHaveLength(1) // one call: a message is never on the wire twice
			expect(h.wa.last.sent).toHaveLength(0)
		}))

	it('never sends again after a frame was written: the delivery is unknown, and the words say how to check', () =>
		withWorld('send-unknown', async (h, w) => {
			const pending = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			h.wa.last.sendFailures = ['after', 'before', 'before']
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			const result = await pending
			expect(result).toMatchObject({ ok: false, code: 'upstream', error: expect.stringContaining('may or may not have been delivered') })
			expect(JSON.stringify(result)).toContain('check messages_list')
			expect(h.wa.last.sendAttempts).toHaveLength(1)
			expect(h.wa.last.sent).toHaveLength(1)
			expect(h.wa.last.calls).toContain('end') // the connection ends and what Baileys held is written
		}))

	it('gives up on a send WhatsApp does not answer, and ends the socket', () =>
		withWorld('send-hung', async (h, w) => {
			const pending = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			h.wa.last.sendHold = new Promise(() => {}) // the call never returns, and no frame is written
			h.wa.last.open()
			await flush()
			await settle(SEND_TIMEOUT_MS + 100)
			expect(await pending).toMatchObject({ ok: false, code: 'upstream', error: expect.stringContaining('nothing was sent') })
			expect(h.wa.last.calls).toContain('end')
			expect(vi.getTimerCount()).toBe(0)
		}))

	it('opens the connection again once when it did not open, and says nothing was sent when it fails twice', () =>
		withWorld('send-connect', async (h, w) => {
			let tries = 0
			h.wa.fetchVersion = async () => {
				if (tries++ < 1) throw new Error('version unreachable')
			}
			expect(await sendAs(h, w.keys.any, to(w.chats.ann))).toMatchObject({ ok: true })
			expect(h.wa.sockets).toHaveLength(1)
			h.wa.fetchVersion = async () => {
				throw new Error('version unreachable')
			}
			const failed = await sendAs(h, w.keys.any, to(w.chats.ann))
			expect(failed).toEqual({ ok: false, code: 'upstream', error: 'could not reach WhatsApp, so nothing was sent; try again shortly' })
		}))

	it('answers without a message id when the store has no copy of what was sent', () =>
		withWorld('send-unechoed', async (h, w) => {
			const pending = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			h.wa.last.echoSent = false
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await pending).toEqual({ ok: true, value: { sent: true, chat: w.chats.ann.id } })
		}))

	it('refuses an account that is not paired', () =>
		inAccount('send-unpaired', async (h) => {
			Object.assign(h.account, { name: DEFAULT_ACCOUNT })
			const key = insertKey(h.account.sql, { name: 'k', hash: 'h', createdAt: 1, send: 'any' })
			const chat = ensureChat(h.account.sql, [ANN], 1).row
			expect(await sendAs(h, key, { chat: chatKey(chat.id), jid: ANN, text: 'hi' })).toEqual({ ok: false, code: 'conflict', error: 'the account is not paired' })
			expect(h.account.sql.all('SELECT 1 FROM send_log')).toHaveLength(0) // a send that cannot be made uses no slot
		}, { sending: true, paired: false }))

	it('does not send when the day\'s rows are short of the reserve, and says when to retry', () =>
		withWorld('send-budget', async (h, w) => {
			const status = h.account.sync.status()
			vi.spyOn(h.account.sync, 'status').mockReturnValue({ ...status, budget: { ...status.budget, left: 100 } })
			const result = await sendAs(h, w.keys.any, to(w.chats.ann))
			expect(result).toMatchObject({ ok: false, code: 'budget', retryAfterSeconds: expect.any(Number) })
			expect(h.wa.sockets).toHaveLength(0)
			expect(h.account.sql.all('SELECT 1 FROM send_log')).toHaveLength(0) // refused before it was counted
		}))
})

describe('the connection a send uses', () => {
	it('waits for a sync run in flight and sends after it has ended, on a socket of its own', () =>
		withWorld('send-after-run', async (h, w) => {
			const { run } = await startRun(h)
			await openQueue(h)
			const pending = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			await settle(100)
			expect(h.wa.sockets).toHaveLength(1) // the run's socket only
			expect(h.wa.last.sendAttempts).toHaveLength(0)
			h.wa.last.queueSent()
			await settle(3_000)
			await run
			await flush()
			expect(h.wa.sockets).toHaveLength(2)
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await pending).toMatchObject({ ok: true })
			expect(h.wa.sockets[0]!.sendAttempts).toHaveLength(0)
			expect(h.wa.last.sent).toHaveLength(1)
		}))

	it('never has a send and a run on the connection at once: a run asked for during a send, and a second send, wait their turn', () =>
		withWorld('send-then-run', async (h, w) => {
			const first = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			const second = h.account.execute('messages.send', to(w.chats.group), caller(w.keys.any))
			const run = h.account.sync.run('alarm')
			const opened = new Set<object>()
			for (let i = 0; i < 12; i++) {
				await flush()
				const socket = h.wa.sockets.at(-1)
				if (socket && !opened.has(socket)) {
					opened.add(socket)
					socket.open()
					socket.startQueue()
					socket.queueSent()
				}
				expect(h.wa.sockets.filter((each) => !each.closed).length).toBeLessThanOrEqual(1)
				await settle(1_000)
			}
			expect(h.wa.sockets).toHaveLength(3)
			expect([await first, await second]).toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })])
			expect(await run).toMatchObject({ ok: true })
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid)).sort()).toEqual([GROUP, ANN])
		}))

	it('stores what the socket receives while it sends: the connection is the intake\'s', () =>
		withWorld('send-receives', async (h, w) => {
			const pending = h.account.execute('messages.send', to(w.chats.ann), caller(w.keys.any))
			await flush()
			const socket = h.wa.last
			let release!: () => void
			socket.sendHold = new Promise<void>((resolve) => (release = resolve)) // WhatsApp is slow to answer the send
			socket.open()
			await flush()
			void socket.receive(message({ id: 'IN1', chat: BOB, at: 5, text: 'a message that arrived on the way' }))
			await flush()
			release()
			await settle(ECHO)
			expect(await pending).toMatchObject({ ok: true })
			expect(getMessageByKey(h.sql, findChat(h.sql, [BOB])!.row.id, 'IN1')).toMatchObject({ text: 'a message that arrived on the way', fromMe: false })
		}))

	it('stores a text of 40 characters or more, which the edge cannot encode without the buffer shim', () =>
		withWorld('send-long', async (h, w) => {
			const text = 'a text long enough to need the encoder: '.repeat(3)
			expect(await sendAs(h, w.keys.any, to(w.chats.ann, text))).toMatchObject({ ok: true })
			const row = getMessageByKey(h.sql, findChat(h.sql, [ANN])!.row.id, h.wa.last.sent[0]!.messageId)
			expect(row).toMatchObject({ text, fromMe: true })
			expect(h.sql.all<{ n: number }>('SELECT length(raw) AS n FROM messages WHERE wa_id = ?', h.wa.last.sent[0]!.messageId)[0]!.n).toBeGreaterThan(text.length)
		}))
})

describe('rows written by a send, pinned (PLAN.md, "The daily write budget")', () => {
	it('is the count log row, the message with its FTS5 entry and the chat update, for a person and for a group of ten', () =>
		withWorld('send-rows', async (h, w) => {
			const rows = async (chat: { id: string; jid: string }) => {
				await settle(2_000) // each send in a second of its own: a chat's update is 2 rows only when the message is newer than its last
				const before = h.account.sql.counts.written
				expect(await sendAs(h, w.keys.any, to(chat))).toMatchObject({ ok: true })
				return h.account.sql.counts.written - before
			}
			await rows(w.chats.ann) // a first send finds the day's counters and the chat's first message
			const person = await rows(w.chats.ann)
			const group = await rows(w.chats.big)
			expect({ person, group }).toEqual({ person: 9, group: 9 }) // 1 log row, 4 for the message, 2 of FTS5 allowance, 2 for the chat; Signal session rows are Baileys' and not counted yet
		}))
})

describe('Baileys\' retry requests', () => {
	it('answers from the store, for the account\'s own messages only', () =>
		withWorld('send-getmessage', async (h, w) => {
			expect(await sendAs(h, w.keys.any, to(w.chats.ann, 'hello again'))).toMatchObject({ ok: true })
			const id = h.wa.last.sent[0]!.messageId
			const get = storedMessage(h.account.sql, () => true)
			expect(await get({ remoteJid: ANN, fromMe: true, id })).toEqual(expect.objectContaining({ conversation: 'hello again' }))
			expect(await get({ remoteJid: ANN, fromMe: false, id })).toBeUndefined()
			expect(await get({ remoteJid: ANN, fromMe: true, id: 'nope' })).toBeUndefined()
			expect(await get({ remoteJid: BOB, fromMe: true, id })).toBeUndefined()
			expect(await get({ remoteJid: undefined, fromMe: true, id })).toBeUndefined()
			expect(await get({ remoteJid: '15550009999@s.whatsapp.net', fromMe: true, id })).toBeUndefined() // no such chat
			const own = findChat(h.account.sql, [ANN])!.row.id
			h.account.sql.run("INSERT INTO messages (chat_id, wa_id, from_me, ts, kind, source, raw) VALUES (?, 'EMPTY', 1, 1, 'text', 'live', x'0a00'), (?, 'NORAW', 1, 1, 'text', 'live', NULL)", own, own)
			for (const logged of ['EMPTY', 'NORAW', 'THEIRS']) h.account.sql.run('INSERT INTO send_log (key_id, at, wa_id) VALUES (1, ?, ?)', Date.now(), logged) // in the log, so only the row itself can refuse it
			expect(await get({ remoteJid: ANN, fromMe: true, id: 'EMPTY' })).toBeUndefined() // stored bytes that hold no message
			expect(await get({ remoteJid: ANN, fromMe: true, id: 'NORAW' })).toBeUndefined()
			const stored = ensureChat(h.account.sql, [BOB], 1).row.id
			h.account.sql.run("INSERT INTO messages (chat_id, wa_id, from_me, ts, kind, source, raw) VALUES (?, 'THEIRS', 0, 1, 'text', 'live', x'0a00')", stored)
			expect(await get({ remoteJid: BOB, fromMe: true, id: 'THEIRS' })).toBeUndefined() // a row that is not ours is never handed back, whatever the key says
		}))
})

describe('Baileys\' retry requests follow the owner\'s switch', () => {
	it('answer while sending is on, stop when it is turned off, and answer again when it is turned on, on the same object', () =>
		withWorld('send-getmessage-switch', async (h, w) => {
			expect(await sendAs(h, w.keys.any, to(w.chats.ann, 'hello again'))).toMatchObject({ ok: true })
			const key = { remoteJid: ANN, fromMe: true, id: h.wa.last.sent[0]!.messageId }
			expect(await h.account.getMessage(key)).toEqual(expect.objectContaining({ conversation: 'hello again' }))
			await h.account.execute('mode.set', { mode: 'read-only' }, PAGES_CALLER)
			expect(await h.account.getMessage(key)).toBeUndefined()
			await h.account.execute('mode.set', { mode: 'read-send' }, PAGES_CALLER)
			expect(await h.account.getMessage(key)).toEqual(expect.objectContaining({ conversation: 'hello again' }))
		}))
})

describe('Baileys\' retry requests are answered only for what this service sent', () => {
	it('answers nothing in read-only mode, for a message not in the send log, or for one sent more than a day ago', () =>
		withWorld('send-getmessage-gates', async (h, w) => {
			expect(await sendAs(h, w.keys.any, to(w.chats.ann, 'hello again'))).toMatchObject({ ok: true })
			const id = h.wa.last.sent[0]!.messageId
			const key = { remoteJid: ANN, fromMe: true, id }
			expect(await storedMessage(h.account.sql, () => true)(key)).toEqual(expect.objectContaining({ conversation: 'hello again' }))
			expect(await storedMessage(h.account.sql, () => false)(key)).toBeUndefined() // read-only mode: a peer's retry request puts nothing on the wire
			h.account.sql.run("UPDATE send_log SET wa_id = 'something-else'")
			expect(await storedMessage(h.account.sql, () => true)(key)).toBeUndefined() // a stored message of the owner's own that this service did not send
			h.account.sql.run('UPDATE send_log SET wa_id = ?, at = ?', id, Date.now() - 25 * 3_600_000)
			expect(await storedMessage(h.account.sql, () => true)(key)).toBeUndefined() // older than the day the log is kept
		}))
})

describe('a queued send is checked again when its turn comes', () => {
	/** A first send held inside WhatsApp's call, and a second behind it, queued in `exclusive`. */
	async function queued(h: Harness, w: World, key: number, chat: { id: string; jid: string }) {
		const first = h.account.execute('messages.send', to(w.chats.group), caller(w.keys.any))
		await flush()
		let release!: () => void
		h.wa.last.sendHold = new Promise<void>((resolve) => (release = resolve))
		h.wa.last.open()
		await flush()
		const second = h.account.execute('messages.send', to(chat), caller(key))
		await flush()
		return { first, second, release }
	}

	it('refuses a send whose key was narrowed while it waited, and opens nothing for it', () =>
		withWorld('send-recheck-key', async (h, w) => {
			const { first, second, release } = await queued(h, w, w.keys.a, w.chats.ann)
			setKeySend(h.account.sql, w.keys.a, 'none') // after the second was accepted, before its turn
			release()
			await settle(ECHO)
			expect(await first).toMatchObject({ ok: true })
			expect(await second).toEqual({ ok: false, code: 'forbidden', error: 'this key cannot send; the owner can allow it on the account page' })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid))).toEqual([GROUP])
		}))

	it('refuses a send whose chat left the key\'s list while it waited', () =>
		withWorld('send-recheck-list', async (h, w) => {
			const { second, release } = await queued(h, w, w.keys.a, w.chats.ann)
			h.account.sql.run('DELETE FROM key_chats WHERE key_id = ?', w.keys.a)
			release()
			await settle(ECHO)
			expect(await second).toMatchObject({ ok: false, code: 'forbidden', error: expect.stringContaining('may not send to that chat') })
			expect(h.wa.sockets).toHaveLength(1)
		}))

	it('refuses a send that waited more than the bound for its turn, says when to retry, and sends nothing', () =>
		withWorld('send-too-late', async (h, w) => {
			const { second, release } = await queued(h, w, w.keys.any, w.chats.ann)
			await settle(MAX_QUEUE_WAIT_MS + 1_000)
			release()
			await settle(ECHO)
			expect(await second).toEqual({ ok: false, code: 'budget', error: `the account was busy for more than ${MAX_QUEUE_WAIT_MS / 1000} seconds, so nothing was sent; try again`, retryAfterSeconds: 30 })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid))).toEqual([GROUP])
		}))

	it('refuses a send whose account stopped being paired while it waited, and opens nothing', () =>
		withWorld('send-recheck-paired', async (h, w) => {
			const { second, release } = await queued(h, w, w.keys.any, w.chats.ann)
			vi.spyOn(h.account.session, 'state', 'get').mockReturnValue({ kind: 'unpaired' })
			release()
			await settle(ECHO)
			expect(await second).toEqual({ ok: false, code: 'conflict', error: 'the account is not paired' })
			expect(h.wa.sockets).toHaveLength(1)
		}))

	it('refuses a send whose key was narrowed while its connection opened, and puts nothing on the wire', () =>
		withWorld('send-recheck-open', async (h, w) => {
			const { second, release } = await queued(h, w, w.keys.any, w.chats.ann)
			release()
			await settle(100)
			setKeySend(h.account.sql, w.keys.any, 'none') // after its turn came, before the connection opened
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await second).toEqual({ ok: false, code: 'forbidden', error: 'this key cannot send; the owner can allow it on the account page' })
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid))).toEqual([GROUP])
		}))

	it('refuses a send whose owner turned sending off while it waited, and opens nothing for it', () =>
		withWorld('send-recheck-mode-queued', async (h, w) => {
			const { first, second, release } = await queued(h, w, w.keys.any, w.chats.ann)
			h.account.modes.set('read-only', Date.now()) // after the second was accepted, before its turn
			release()
			await settle(ECHO)
			expect(await first).toMatchObject({ ok: true })
			expect(await second).toEqual({ ok: false, code: 'forbidden', error: SENDING_OFF })
			expect(h.wa.sockets).toHaveLength(1)
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid))).toEqual([GROUP])
		}))

	it('refuses a send whose owner turned sending off while its connection opened, and puts nothing on the wire', () =>
		withWorld('send-recheck-mode-open', async (h, w) => {
			const { second, release } = await queued(h, w, w.keys.any, w.chats.ann)
			release()
			await settle(100)
			h.account.modes.set('read-only', Date.now()) // after its turn came, before the connection opened
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await second).toEqual({ ok: false, code: 'forbidden', error: SENDING_OFF })
			expect(h.wa.sockets.flatMap((socket) => socket.sent.map((each) => each.jid))).toEqual([GROUP])
		}))

	it('lets a send that waited less than the bound go ahead', () =>
		withWorld('send-in-time', async (h, w) => {
			const { second, release } = await queued(h, w, w.keys.any, w.chats.ann)
			await settle(MAX_QUEUE_WAIT_MS - 1_000)
			release()
			await settle(100)
			h.wa.last.open()
			await flush()
			await settle(ECHO)
			expect(await second).toMatchObject({ ok: true })
		}))
})

describe('only the default account sends', () => {
	it('refuses a send on any other account in words that say so, before anything else', () =>
		inAccount('send-elsewhere', async (h) => {
			expect(await sendAs(h, 1, { chat: 'chat_1', jid: ANN, text: 'hi' })).toEqual({ ok: false, code: 'forbidden', error: 'sending is only from the default account, which holds the keys' })
			expect(h.wa.sockets).toHaveLength(0)
		}, { sending: true }))
})

describe('what happens to a key\'s list as the key changes, seen through a send', () => {
	const NOT_LISTED = { ok: false, code: 'forbidden', error: expect.stringContaining('may not send to that chat') }

	it('keeps the list when the key is widened and narrowed again, drops it when the key is narrowed to nothing', () =>
		withWorld('send-list-life', async (h, w) => {
			const set = (id: number, send: SendMode) => expect(h.account.execute('key.send', { id, send }, PAGES_CALLER)).resolves.toMatchObject({ ok: true })
			await set(w.keys.b, 'any')
			await set(w.keys.b, 'listed')
			expect(await sendAs(h, w.keys.b, to(w.chats.bob))).toMatchObject({ ok: true }) // the list came back with the setting
			await set(w.keys.a, 'none')
			await set(w.keys.a, 'listed')
			expect(await sendAs(h, w.keys.a, to(w.chats.ann))).toEqual(NOT_LISTED) // narrowed to nothing: the list went
		}))

	it('survives a rotation of the key, and goes with the key when it is revoked', () =>
		withWorld('send-list-rotate', async (h, w) => {
			expect(rotateKeySecret(h.account.sql, w.keys.b, 'new-hash', 2)).toMatchObject({ id: w.keys.b })
			expect(await sendAs(h, w.keys.b, to(w.chats.bob))).toMatchObject({ ok: true })
			expect(deleteKey(h.account.sql, w.keys.b)).toBe(true)
			expect(await sendAs(h, w.keys.b, to(w.chats.bob))).toMatchObject({ ok: false, code: 'forbidden' }) // a revoked key sends nothing, and no new key takes its list
			const fresh = insertKey(h.account.sql, { name: 'fresh', hash: 'hash-fresh', createdAt: 3, send: 'listed' })
			expect(await sendAs(h, fresh, to(w.chats.bob))).toEqual(NOT_LISTED)
		}))
})
