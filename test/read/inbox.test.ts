import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import { TEXT_BOUND } from '../../src/read/messages'
import { ensureChat } from '../../src/store/chats'
import { insertMessage } from '../../src/store/messages'
import { messageKey } from '../../src/store/ids'
import type { EpochMs, MessageId } from '../../src/store/types'
import { ANN_LID, BOB } from '../fixtures/events'
import { get, iso, seedReadAccount, SYNCED_AT, T } from './fixture'
import type { Seeded } from './fixture'

const ACCOUNT = 'read-inbox'
let k: Seeded

beforeAll(async () => {
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

const json = async (res: Response): Promise<any> => res.json() // a response body is whatever the route sent
const inbox = async (account: string, query: string) => {
	const res = await get(account, `/messages?${query}`)
	expect(res.status).toBe(200)
	return json(res)
}
const order = ({ m }: Seeded) => [m.long, m.count, m.drive, m.who, m.ping, m.ghost, m.orphan, m.quoting, m.photo, m.revoked, m.edited, m.reply, m.hello]

describe('GET /messages', () => {
	it('lists the messages of every chat from the time on, newest first, each with its chat and the chat name', async () => {
		const body = await inbox(ACCOUNT, `since=${iso(T + 9_000)}`)
		expect(body.items.map((m: { id: string }) => m.id)).toEqual([k.m.long, k.m.count, k.m.drive, k.m.who, k.m.ping])
		expect(body.items.map((m: { chat: string; chatName: string }) => [m.chat, m.chatName])).toEqual([
			[k.group, 'Trip planning'],
			[k.group, 'Trip planning'],
			[k.group, 'Trip planning'],
			[k.group, 'Trip planning'],
			[k.bob, 'Bob P'],
		])
		expect(body).toMatchObject({ nextCursor: null, syncedAt: iso(SYNCED_AT) })
	})

	it('shows a message as messages.list does, the same fields and the same cut, plus the chat name', async () => {
		const listed = await json(await get(ACCOUNT, `/chats/${k.ann}/messages`))
		const since = await inbox(ACCOUNT, `since=${iso(T)}&limit=200`)
		for (const item of listed.items) expect(since.items.find((m: { id: string }) => m.id === item.id)).toEqual({ ...item, chatName: 'Ann Example' })
		const long = since.items.find((m: { id: string }) => m.id === k.m.long)
		expect(long).toMatchObject({ isExcerpt: true, from: { name: 'Bob P' } })
		expect(long.text.length).toBeLessThanOrEqual(TEXT_BOUND + 1)
		expect(since.items.map((m: { id: string }) => m.id)).toEqual(order(k))
	})

	it('keeps only what others sent with incoming=true', async () => {
		const all = await inbox(ACCOUNT, `since=${iso(T)}&limit=200`)
		const incoming = await inbox(ACCOUNT, `since=${iso(T)}&incoming=true&limit=200`)
		const mine = all.items.filter((m: { from: { me: boolean } }) => m.from.me).map((m: { id: string }) => m.id)
		expect(mine).toEqual([k.m.quoting, k.m.reply])
		expect(incoming.items.map((m: { id: string }) => m.id)).toEqual(all.items.map((m: { id: string }) => m.id).filter((id: string) => !mine.includes(id)))
		expect((await inbox(ACCOUNT, `since=${iso(T)}&incoming=false&limit=200`)).items).toEqual(all.items)
	})

	it('lists the newest messages of every chat with neither `since` nor `after`', async () => {
		expect((await inbox(ACCOUNT, 'limit=200')).items.map((m: { id: string }) => m.id)).toEqual(order(k))
	})

	it('keeps a message stamped at `since`, to the millisecond, and leaves out one stamped before it', async () => {
		expect((await inbox(ACCOUNT, `since=${iso(T)}&limit=200`)).items.map((m: { id: string }) => m.id)).toContain(k.m.hello)
		expect((await inbox(ACCOUNT, `since=${iso(T + 1)}&limit=200`)).items.map((m: { id: string }) => m.id)).not.toContain(k.m.hello)
		expect((await inbox(ACCOUNT, `since=${iso(T + 13_000)}`)).items.map((m: { id: string }) => m.id)).toEqual([k.m.long])
		expect((await inbox(ACCOUNT, `since=${iso(T + 13_001)}`)).items).toEqual([])
	})

	it('keeps a message whose stored time is not a whole second, which an id rounded to the next second skipped', async () => {
		const account = 'read-inbox-fraction'
		const id = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			return messageKey(insertMessage(sql, { chatId: ensureChat(sql, [BOB], 1).row.id, waId: 'NOSTAMP', fromMe: false, ts: (T + 20_500) as EpochMs, kind: 'text', text: 'stamped on arrival', source: 'live' }).id) // a message with no timestamp keeps its receive time
		})
		expect((await inbox(account, `since=${iso(T + 20_200)}`)).items.map((m: { id: string }) => m.id)).toEqual([id])
		expect((await inbox(account, `since=${iso(T + 20_500)}`)).items.map((m: { id: string }) => m.id)).toEqual([id])
		expect((await inbox(account, `since=${iso(T + 20_501)}`)).items).toEqual([])
	})

	it('takes `after`, a message id, and lists only what comes after it in time order, never the message itself', async () => {
		const all = order(k)
		expect((await inbox(ACCOUNT, `after=${k.m.ping}&limit=200`)).items.map((m: { id: string }) => m.id)).toEqual(all.slice(0, all.indexOf(k.m.ping)))
		expect((await inbox(ACCOUNT, `after=${k.m.long}`)).items).toEqual([]) // the newest: nothing after it, and no repeat
		expect((await inbox(ACCOUNT, `after=${k.m.hello}&since=${iso(T + 12_000)}&limit=200`)).items.map((m: { id: string }) => m.id)).toEqual([k.m.long, k.m.count]) // both bounds hold
		for (const after of ['msg_0', messageKey(1 as MessageId)]) { // one it cannot read, and one well formed that names no stored message, as a stale id would
			const res = await get(ACCOUNT, `/messages?after=${after}`)
			expect(res.status).toBe(404)
			expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'there is no such message: take the id from a message list, a search result or the inbox' } })
		}
	})

	it('reads the forms of a time a client writes: no milliseconds, a percent-escaped colon, and a time long before or after every message', async () => {
		expect((await inbox(ACCOUNT, `since=${iso(T + 13_000).replace('.000', '')}`)).items).toHaveLength(1)
		expect((await inbox(ACCOUNT, `since=${encodeURIComponent(iso(T + 13_000))}`)).items).toHaveLength(1)
		expect((await inbox(ACCOUNT, 'since=1970-01-01T00:00:00Z&limit=200')).items).toHaveLength(13)
		expect((await inbox(ACCOUNT, 'since=9999-12-31T23:59:59.999Z')).items).toEqual([])
	})

	it('pages with a cursor of its own, and a message that arrives between two pages is neither repeated nor skipped', async () => {
		const account = 'read-inbox-paging'
		const seeded = await seedReadAccount(account)
		const first = await inbox(account, `since=${iso(T)}&limit=5`)
		expect(first.items.map((m: { id: string }) => m.id)).toEqual(order(seeded).slice(0, 5))
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			insertMessage(sql, { chatId: ensureChat(sql, [BOB], 1).row.id, waId: 'NEW', fromMe: false, ts: (T + 60_000) as EpochMs, kind: 'text', text: 'arrived later', source: 'live' })
		})
		const second = await inbox(account, `since=${iso(T)}&limit=5&cursor=${first.nextCursor}`)
		expect(second.items.map((m: { id: string }) => m.id)).toEqual(order(seeded).slice(5, 10))
		const third = await inbox(account, `since=${iso(T)}&limit=5&cursor=${second.nextCursor}`)
		expect(third.items.map((m: { id: string }) => m.id)).toEqual(order(seeded).slice(10))
		expect(third.nextCursor).toBeNull()
		expect((await inbox(account, `since=${iso(T)}&limit=1`)).items[0].text).toBe('arrived later') // a new first page has it
	})

	it('pages 20 by default and refuses a cursor that another list made', async () => {
		expect((await inbox(ACCOUNT, 'since=1970-01-01T00:00:00Z')).items).toHaveLength(13)
		const chats = await json(await get(ACCOUNT, '/chats?limit=1'))
		const listed = await json(await get(ACCOUNT, `/chats/${k.ann}/messages?limit=1`))
		expect((await get(ACCOUNT, `/messages?since=${iso(T)}&cursor=${chats.nextCursor}`)).status).toBe(404)
		expect((await get(ACCOUNT, `/messages?since=${iso(T)}&cursor=${listed.nextCursor}`)).status).toBe(404) // the cursor of messages.list is not this list's
	})

	it('names a sender it knows and leaves out the one it does not, as every list does', async () => {
		const body = await inbox(ACCOUNT, `since=${iso(T + 12_000)}&limit=2`)
		expect(body.items.map((m: { from: object }) => m.from)).toEqual([{ jid: BOB, name: 'Bob P' }, { jid: '86420864208642@lid' }])
		const ann = (await inbox(ACCOUNT, `since=${iso(T)}&limit=200`)).items.find((m: { id: string }) => m.id === k.m.hello)
		expect(ann.from).toEqual({ jid: ANN_LID, name: 'Ann Example' })
	})

	it.each([
		['since is not a time', 'since=today', 'since must be an ISO 8601 time in UTC ending in Z'],
		['since has an offset', 'since=2026-12-14T09:30:00%2B02:00', 'since must be an ISO 8601 time in UTC ending in Z'],
		['since is a date', 'since=2026-12-14', 'since must be an ISO 8601 time in UTC ending in Z'],
		['since is not a date', 'since=2026-13-45T00:00:00Z', 'since must be a date and a time that exist'],
		['since is a day February does not have', 'since=2026-02-30T00:00:00Z', 'since must be a date and a time that exist'], // V8 reads it as March 2
		['since is the 24th hour', 'since=2026-12-14T24:00:00Z', 'since must be a date and a time that exist'], // V8 reads it as the next day
		['since has a 60th second', 'since=2026-12-14T09:30:60.000Z', 'since must be a date and a time that exist'],
		['incoming is not a boolean', `since=${new Date(T).toISOString()}&incoming=yes`, 'incoming must be true or false'],
		['limit is out of range', `since=${new Date(T).toISOString()}&limit=0`, 'limit must be a whole number from 1 to 200'],
	])('refuses a request when %s, naming the rule and never quoting what was sent', async (_name, query, message) => {
		const res = await get(ACCOUNT, `/messages?${query}`)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: { code: 'params', message } })
	})
})

describe('GET /chats?unread=true', () => {
	it('keeps the chats with a message not yet read, newest activity first', async () => {
		const unread = await json(await get(ACCOUNT, '/chats?unread=true'))
		expect(unread.items.map((chat: { id: string; unreadCount: number }) => [chat.id, chat.unreadCount])).toEqual([[k.bob, 1], [k.ann, 2]])
		const all = await json(await get(ACCOUNT, '/chats?unread=false'))
		expect(all.items).toHaveLength(4)
		expect((await json(await get(ACCOUNT, '/chats'))).items).toHaveLength(4)
	})

	it('pages and combines with kind', async () => {
		const first = await json(await get(ACCOUNT, '/chats?unread=true&limit=1'))
		expect(first.items.map((chat: { id: string }) => chat.id)).toEqual([k.bob])
		const second = await json(await get(ACCOUNT, `/chats?unread=true&limit=1&cursor=${first.nextCursor}`))
		expect(second.items.map((chat: { id: string }) => chat.id)).toEqual([k.ann])
		expect(second.nextCursor).toBeNull()
		expect((await json(await get(ACCOUNT, '/chats?unread=true&kind=group'))).items).toEqual([])
		expect((await get(ACCOUNT, '/chats?unread=maybe')).status).toBe(400)
	})

	it('says none for an account with none unread', async () => {
		const account = 'read-inbox-none'
		await seedReadAccount(account)
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			new Sql(state.storage).run('UPDATE chats SET unread_count = 0')
		})
		expect((await json(await get(account, '/chats?unread=true'))).items).toEqual([])
	})
})
