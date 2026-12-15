import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import { ensureChat, updateChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'
import { insertMessage, setMessageReactions } from '../../src/store/messages'
import { TEXT_BOUND } from '../../src/read/messages'
import { chatKey, messageKey, parseChatKey } from '../../src/store/ids'
import { addTransactionCapability } from 'baileys'
import { LIDMappingStore } from 'baileys/lib/Signal/lid-mapping.js'
import { AuthStore } from '../../src/wa/auth-store'
import { silentLogger } from '../silent-logger'
import type { ChatId, EpochMs } from '../../src/store/types'
import { ANN, ANN_LID, BOB, GROUP } from '../fixtures/events'
import { failure } from '../helpers'
import { CY, get, iso, LONG_TEXT, post, seedReadAccount, STRANGER_LID, SYNCED_AT, T } from './fixture'
import type { Seeded } from './fixture'

const ACCOUNT = 'read-main'
let k: Seeded

beforeAll(async () => {
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

const json = async (res: Response): Promise<any> => res.json() // a response body is whatever the route sent

const ann = () => ({ id: k.ann, jid: ANN_LID, kind: 'dm', name: 'Ann Example', lastMessageAt: iso(T + 8_500), unreadCount: 2, archived: false, pinned: true })

describe('GET /chats', () => {
	it('lists chats newest activity first, named by their contacts, with the time of the last sync', async () => {
		const res = await get(ACCOUNT, '/chats')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			items: [
				{ id: k.group, jid: GROUP, kind: 'group', name: 'Trip planning', lastMessageAt: iso(T + 13_000), unreadCount: 0, archived: false, pinned: false },
				{ id: k.bob, jid: BOB, kind: 'dm', name: 'Bob P', lastMessageAt: iso(T + 9_000), unreadCount: 1, archived: false, pinned: false },
				ann(),
				{ id: k.empty, jid: CY, kind: 'dm', name: 'Cy Shop', lastMessageAt: null, unreadCount: 0, archived: false, pinned: false },
			],
			nextCursor: null,
			syncedAt: iso(SYNCED_AT),
		})
	})

	it('filters by kind', async () => {
		const body = await json(await get(ACCOUNT, '/chats?kind=group'))
		expect(body.items.map((chat: { id: string }) => chat.id)).toEqual([k.group])
	})

	it('refuses a kind it does not have', async () => {
		const res = await get(ACCOUNT, '/chats?kind=channel')
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', expect.stringContaining('kind must be one of dm, group')))
	})

	it('pages with the cursor it returns, and the pages join into the whole list', async () => {
		const all = (await json(await get(ACCOUNT, '/chats'))).items.map((chat: { id: string }) => chat.id)
		const seen: string[] = []
		let cursor: string | null = null
		for (let pages = 0; pages < 5; pages++) {
			const body: { items: { id: string }[]; nextCursor: string | null } = await json(await get(ACCOUNT, `/chats?limit=3${cursor ? `&cursor=${cursor}` : ''}`))
			seen.push(...body.items.map((chat) => chat.id))
			cursor = body.nextCursor
			if (cursor === null) break
		}
		expect(seen).toEqual(all)
	})

	it('keeps its place when a chat with newer activity arrives between pages', async () => {
		const account = 'read-chats-arrive'
		const first = await seedReadAccount(account)
		const page = await json(await get(account, '/chats?limit=2'))
		expect(page.items.map((chat: { id: string }) => chat.id)).toEqual([first.group, first.bob])
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			const id = ensureChat(sql, ['15550007777@s.whatsapp.net'], 2).row.id
			updateChat(sql, id, { lastMessageAt: T + 99_000 }, 2)
		})
		const next = await json(await get(account, `/chats?limit=2&cursor=${page.nextCursor}`))
		expect(next.items.map((chat: { id: string }) => chat.id)).toEqual([first.ann, first.empty])
	})

	it.each([[1], [200]])('takes limit %i', async (limit) => {
		const body = await json(await get(ACCOUNT, `/chats?limit=${limit}`))
		expect(body.items.length).toBe(Math.min(limit, 4))
	})

	it.each([['0'], ['201'], ['2.5'], ['-1'], ['many'], ['1000000']])('refuses limit=%s as a parameter error', async (limit) => {
		const res = await get(ACCOUNT, `/chats?limit=${limit}`)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', expect.stringMatching(/limit must be a whole number/)))
	})

	it('says null for syncedAt before the first sync', async () => {
		await seedReadAccount('read-unsynced', { syncedAt: null })
		expect((await json(await get('read-unsynced', '/chats'))).syncedAt).toBeNull()
	})

	it('needs the token', async () => {
		expect((await get(ACCOUNT, '/chats', { token: null })).status).toBe(401)
	})

	it('answers an empty account with an empty list', async () => {
		expect(await json(await get('read-nothing', '/chats'))).toEqual({ items: [], nextCursor: null, syncedAt: null })
	})
})

describe('GET /chats/:chat', () => {
	it('returns a group with its details and the count of its members, and names them only when asked', async () => {
		const lean = await json(await get(ACCOUNT, `/chats/${k.group}`))
		expect(lean.item.group).toEqual({ description: 'Where and when', ownerJid: ANN_LID, memberCount: 3 })
		expect(await json(await get(ACCOUNT, `/chats/${k.group}?members=false`))).toEqual(lean)
		const res = await get(ACCOUNT, `/chats/${k.group}?members=true`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			item: {
				id: k.group,
				jid: GROUP,
				kind: 'group',
				name: 'Trip planning',
				lastMessageAt: iso(T + 13_000),
				unreadCount: 0,
				archived: false,
				pinned: false,
				altJid: null,
				group: {
					description: 'Where and when',
					ownerJid: ANN_LID,
					memberCount: 3,
					participants: [
						{ jid: ANN_LID, altJid: ANN, name: 'Ann Example', admin: 'admin' },
						{ jid: BOB, altJid: null, name: 'Bob P', admin: 'superadmin' },
						{ jid: STRANGER_LID, altJid: null, name: null, admin: null },
					],
				},
			},
			syncedAt: iso(SYNCED_AT),
		})
	})

	it('says members=true of a chat with no group details is still no group, and refuses a members that is not true or false', async () => {
		expect((await json(await get(ACCOUNT, `/chats/${k.ann}?members=true`))).item.group).toBeNull()
		const res = await get(ACCOUNT, `/chats/${k.group}?members=maybe`)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'members must be true or false'))
	})

	it('returns a one-to-one chat with no group', async () => {
		expect(await json(await get(ACCOUNT, `/chats/${k.ann}`))).toEqual({ item: { ...ann(), altJid: ANN, group: null }, syncedAt: iso(SYNCED_AT) })
	})

	it.each([['chat_9999'], ['chat_0'], ['chat_01'], ['chat_-1'], ['chat_1.5'], ['chat_'], ['chat_99999999999999999999'], ['msg_1'], ['1'], ['x']])('answers not_found for %s, and never quotes it', async (id) => {
		const res = await get(ACCOUNT, `/chats/${id}`)
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found', 'there is no such chat: take the id from a chat list or a search result'))
	})
})

describe('POST /chats/lookup', () => {
	it.each([['+1 (555) 000-1111'], ['15550001111'], ['1-555-000-1111'], ['+15550001111']])('finds Ann by the number as a person types it, %s, though her chat is held under a LID', async (phone) => {
		const res = await post(ACCOUNT, '/chats/lookup', { phone })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			items: [ann()],
			contact: { pn: ANN, lid: ANN_LID, name: 'Ann Example', chat: k.ann },
			syncedAt: iso(SYNCED_AT),
		})
	})

	it('finds a chat held under a phone number, and the contact named by a verified business name', async () => {
		const body = await json(await post(ACCOUNT, '/chats/lookup', { phone: '15550003333' }))
		expect(body.items.map((chat: { id: string }) => chat.id)).toEqual([k.empty])
		expect(body.contact).toEqual({ pn: CY, lid: null, name: 'Cy Shop', chat: k.empty })
	})

	it('answers an unknown number with nothing, not an error', async () => {
		expect(await json(await post(ACCOUNT, '/chats/lookup', { phone: '15550009999' }))).toEqual({ items: [], contact: null, syncedAt: iso(SYNCED_AT) })
	})

	it('finds a chat held only under the LID the contact has for the number, and both rows of a split', async () => {
		const account = 'read-lookup'
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			upsertContact(sql, { jids: ['15550004444@s.whatsapp.net', '97531246809753@lid'], pushName: 'Dee' }, 1)
			const byLid = ensureChat(sql, ['97531246809753@lid'], 1).row.id
			updateChat(sql, byLid, { lastMessageAt: T }, 1)
			const byPn = ensureChat(sql, ['15550004444@s.whatsapp.net'], 1) // the chat of the same person under the other form: two rows, never merged
			updateChat(sql, byPn.row.id, { lastMessageAt: T + 1 }, 1)
		})
		const body = await json(await post(account, '/chats/lookup', { phone: '+1 555 000 4444' }))
		expect(body.items.map((chat: { jid: string; name: string }) => [chat.jid, chat.name])).toEqual([
			['15550004444@s.whatsapp.net', 'Dee'],
			['97531246809753@lid', 'Dee'],
		])
	})

	it('finds a chat held under a LID when only the mapping Baileys keeps knows the pair, with no contact for either form', async () => {
		const account = 'read-lookup-mapping'
		const lid = await runInDurableObject(env.ACCOUNT.getByName(account), async (_instance, state) => {
			const sql = new Sql(state.storage)
			const mappings = new LIDMappingStore(addTransactionCapability(new AuthStore(sql).keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), silentLogger)
			await mappings.storeLIDPNMappings([{ lid: '97531246801111:2@lid', pn: '15550005555:2@s.whatsapp.net' }])
			return chatKey(ensureChat(sql, ['97531246801111@lid'], 1).row.id)
		})
		expect(await json(await post(account, '/chats/lookup', { phone: '+1 555 000 5555' }))).toEqual({
			items: [{ id: lid, jid: '97531246801111@lid', kind: 'dm', name: null, lastMessageAt: null, unreadCount: 0, archived: false, pinned: false }],
			contact: null,
			syncedAt: null,
		})
	})

	it('gives the contact of a number with no chat, whose chat is null', async () => {
		const account = 'read-lookup-nochat'
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			upsertContact(new Sql(state.storage), { jids: ['15550001234@s.whatsapp.net'], pushName: 'Eli' }, 1)
		})
		expect(await json(await post(account, '/chats/lookup', { phone: '15550001234' }))).toEqual({ items: [], contact: { pn: '15550001234@s.whatsapp.net', lid: null, name: 'Eli', chat: null }, syncedAt: null })
	})

	it('finds the chat of a number whose LID mapping row does not parse, as if there were no mapping', async () => {
		const account = 'read-lookup-bad-mapping'
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			sql.run("INSERT INTO signal_keys (type, id, value) VALUES ('lid-mapping', '15550007777', '{not json')")
			ensureChat(sql, ['15550007777@s.whatsapp.net'], 1)
		})
		const res = await post(account, '/chats/lookup', { phone: '15550007777' })
		expect(res.status).toBe(200)
		expect((await json(res)).items.map((chat: { jid: string }) => chat.jid)).toEqual(['15550007777@s.whatsapp.net'])
	})

	it('names a person held as two contact rows by the saved name on either, and carries both forms, as the chat views do', async () => {
		const account = 'read-lookup-split'
		await runInDurableObject(env.ACCOUNT.getByName(account), async (_instance, state) => {
			const sql = new Sql(state.storage)
			upsertContact(sql, { jids: ['15550006666@s.whatsapp.net'], pushName: 'Pushy' }, 1) // learned before the mapping: two rows, never merged
			upsertContact(sql, { jids: ['97531246806666@lid'], savedName: 'Saved Sam' }, 1)
			const mappings = new LIDMappingStore(addTransactionCapability(new AuthStore(sql).keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), silentLogger)
			await mappings.storeLIDPNMappings([{ lid: '97531246806666@lid', pn: '15550006666@s.whatsapp.net' }])
			ensureChat(sql, ['97531246806666@lid'], 1)
		})
		const body = await json(await post(account, '/chats/lookup', { phone: '15550006666' }))
		expect(body.contact).toEqual({ pn: '15550006666@s.whatsapp.net', lid: '97531246806666@lid', name: 'Saved Sam', chat: body.items[0].id })
		expect(body.items.map((chat: { name: string }) => chat.name)).toEqual(['Saved Sam'])
	})

	it.each([[{ phone: 'abc' }], [{ phone: '123' }], [{ phone: 15550001111 }], [{}], [{ phone: '15550001111', extra: 1 }], [{ phone: '15550001111', name: 'Ann' }], [{ name: 5 }], [{ name: '' }], [{ name: 'Ann', limit: 0 }]])('refuses %j', async (body) => {
		const res = await post(ACCOUNT, '/chats/lookup', body)
		expect(res.status).toBe(400)
		expect((await json(res)).error.code).toBe('params')
	})

	it('has no number in any URL: the number is not accepted in the query', async () => {
		expect((await get(ACCOUNT, '/chats/lookup?phone=15550001111')).status).toBe(400) // GET /chats/:chat takes no query parameter "phone"
		expect((await post(ACCOUNT, '/chats/lookup?phone=15550001111', {})).status).toBe(400)
	})
})

const textsOf = (body: { items: { text?: string }[] }) => body.items.map((item) => item.text)

describe('GET /chats/:chat/messages', () => {
	it('lists a conversation newest first, with senders, an edit, a revoke, media, a quote and reactions', async () => {
		const res = await get(ACCOUNT, `/chats/${k.ann}/messages`)
		expect(res.status).toBe(200)
		const body = await json(res)
		expect(body.chat).toEqual(ann())
		expect(body.nextCursor).toBeNull()
		expect(body.syncedAt).toBe(iso(SYNCED_AT))
		const person = { jid: ANN_LID, name: 'Ann Example' }
		const base = { chat: k.ann } // absent means none: no edit, revoke, media, quote or reaction
		expect(body.items).toEqual([
			{ ...base, id: k.m.ghost, time: iso(T + 8_500), from: person, kind: 'text', text: 'about that oops', quoted: { id: k.m.revoked, from: person } }, // a revoked quote has no text
			{ ...base, id: k.m.orphan, time: iso(T + 8_000), from: person, kind: 'text', text: 'as I said', quoted: { id: null } },
			{
				...base,
				id: k.m.quoting,
				time: iso(T + 7_000),
				from: { me: true },
				kind: 'text',
				text: 'which picnic?',
				quoted: { id: k.m.hello, text: 'hello from Ann about the picnic', from: person },
				reactions: [
					{ emoji: '👍', count: 1 },
					{ emoji: '❤️', count: 1, byMe: true },
				], // counted, never named, in a list
			},
			{ ...base, id: k.m.photo, time: iso(T + 6_000), from: person, kind: 'image', text: 'the park gate', media: { mime: 'image/jpeg' } }, // the size is in messages.get
			{ ...base, id: k.m.revoked, time: iso(T + 4_000), from: person, kind: 'text', revokedAt: iso(T + 5_000) }, // the text is gone
			{ ...base, id: k.m.edited, time: iso(T + 2_000), from: person, kind: 'text', text: 'can you bring plates and cups', editedAt: iso(T + 3_000) },
			{ ...base, id: k.m.reply, time: iso(T + 1_000), from: { me: true }, kind: 'text', text: 'sounds great, see you at the picnic' },
			{
				...base,
				id: k.m.hello,
				time: iso(T),
				from: person,
				kind: 'text',
				text: 'hello from Ann about the picnic',
				reactions: [
					{ emoji: '😂', count: 1 },
					{ emoji: '🙏', count: 1 }, // the empty reaction after it was a removal and is not counted
				],
			},
		])
	})

	it('cuts an essay from its start, flags it, and keeps every ordinary text whole', async () => {
		const body = await json(await get(ACCOUNT, `/chats/${k.group}/messages`))
		const long = body.items.find((m: { id: string }) => m.id === k.m.long)
		expect(long).toMatchObject({ text: `${LONG_TEXT.slice(0, TEXT_BOUND)}…`, isExcerpt: true })
		expect(body.items.filter((m: { isExcerpt?: boolean }) => m.isExcerpt).map((m: { id: string }) => m.id)).toEqual([k.m.long])
	})

	it('cuts a long quoted text at 300 characters and flags it, so a caller knows to fetch the quoted message', async () => {
		const account = 'read-long-quote'
		const ids = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			const chatId = ensureChat(sql, [BOB], 1).row.id
			const quoted = insertMessage(sql, { chatId, waId: 'ESSAY', fromMe: false, ts: T as EpochMs, kind: 'text', text: LONG_TEXT, source: 'live' })
			insertMessage(sql, { chatId, waId: 'REPLY', fromMe: true, ts: (T + 1) as EpochMs, kind: 'text', text: 'agreed', quotedWaId: 'ESSAY', source: 'live' })
			return { chat: chatKey(chatId), quoted: messageKey(quoted.id) }
		})
		const [reply] = (await json(await get(account, `/chats/${ids.chat}/messages`))).items
		expect(reply.quoted).toEqual({ id: ids.quoted, text: `${LONG_TEXT.slice(0, 300)}…`, isExcerpt: true, from: { jid: BOB } })
	})

	it('names the senders of a group, and what a reply quotes', async () => {
		const body = await json(await get(ACCOUNT, `/chats/${k.group}/messages`))
		const bySender = Object.fromEntries(body.items.map((m: { id: string; from: unknown }) => [m.id, m.from]))
		expect(bySender[k.m.who]).toEqual({ jid: ANN_LID, name: 'Ann Example' })
		expect(bySender[k.m.drive]).toEqual({ jid: BOB, name: 'Bob P' })
		expect(bySender[k.m.count]).toEqual({ jid: STRANGER_LID })
		const drive = body.items.find((m: { id: string }) => m.id === k.m.drive)
		expect(drive.quoted).toEqual({ id: k.m.who, text: 'who is driving', from: { jid: ANN_LID, name: 'Ann Example' } })
		expect(body.chat).toMatchObject({ id: k.group, kind: 'group', name: 'Trip planning' })
	})

	it('pages with the cursor, and a message that arrives between pages shifts nothing', async () => {
		const account = 'read-messages-arrive' // its own account, so the arrival changes no other test
		const own = await seedReadAccount(account)
		const first = await json(await get(account, `/chats/${own.ann}/messages?limit=3`))
		expect(textsOf(first)).toEqual(['about that oops', 'as I said', 'which picnic?'])
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			insertMessage(new Sql(state.storage), { chatId: parseChatKey(own.ann) as ChatId, waId: 'LATE', fromMe: false, ts: (T + 20_000) as EpochMs, kind: 'text', text: 'arrived after the first page', source: 'live' })
		})
		const second = await json(await get(account, `/chats/${own.ann}/messages?limit=3&cursor=${first.nextCursor}`))
		expect(textsOf(second)).toEqual(['the park gate', undefined, 'can you bring plates and cups'])
		const third = await json(await get(account, `/chats/${own.ann}/messages?limit=3&cursor=${second.nextCursor}`))
		expect(textsOf(third)).toEqual(['sounds great, see you at the picnic', 'hello from Ann about the picnic'])
		expect(third.nextCursor).toBeNull()
		expect(textsOf(await json(await get(account, `/chats/${own.ann}/messages?limit=1`)))).toEqual(['arrived after the first page'])
	})

	it('answers not_found for an unknown or malformed chat, and for a cursor from another list, never quoting either', async () => {
		for (const id of ['chat_9999', 'nonsense']) {
			const res = await get(ACCOUNT, `/chats/${id}/messages`)
			expect(res.status).toBe(404)
			expect(await res.json()).toEqual(failure('not_found', 'there is no such chat: take the id from a chat list or a search result'))
		}
		const chats = await json(await get(ACCOUNT, '/chats?limit=1'))
		const search = await json(await post(ACCOUNT, '/messages/search', { query: 'picnic', limit: 1 }))
		for (const cursor of [chats.nextCursor, search.nextCursor, 'garbage', 'x'.repeat(300)]) {
			const res = await get(ACCOUNT, `/chats/${k.ann}/messages?cursor=${cursor}`)
			expect(res.status).toBe(404)
			expect(await res.json()).toEqual(failure('not_found', 'there is no such page: take the cursor from the nextCursor of the previous page of the same list'))
		}
	})

	it.each([['0'], ['201']])('refuses limit=%s', async (limit) => {
		expect((await get(ACCOUNT, `/chats/${k.ann}/messages?limit=${limit}`)).status).toBe(400)
	})

	it('has no messages for a chat with none', async () => {
		expect(await json(await get(ACCOUNT, `/chats/${k.empty}/messages`))).toMatchObject({ items: [], nextCursor: null })
	})
})

describe('POST /messages/search', () => {
	const search = async (body: Record<string, unknown>) => json(await post(ACCOUNT, '/messages/search', body))

	it('finds messages newest first, each with its chat', async () => {
		const body = await search({ query: 'picnic' })
		expect(body.items.map((m: { id: string }) => m.id)).toEqual([k.m.quoting, k.m.reply, k.m.hello])
		expect(body.items[1]).toMatchObject({ chat: k.ann, chatName: 'Ann Example', from: { me: true }, text: 'sounds great, see you at the picnic' })
		expect(body.items[1]).not.toHaveProperty('isExcerpt')
		expect(body.syncedAt).toBe(iso(SYNCED_AT))
	})

	it('matches every word, in the text as it was edited, and never in a revoked one', async () => {
		expect((await search({ query: 'plates cups' })).items.map((m: { id: string }) => m.id)).toEqual([k.m.edited])
		expect((await search({ query: 'wrong chat' })).items).toEqual([]) // revoked: its text is gone from the index
		expect((await search({ query: 'PICNIC Annie' })).items).toEqual([])
	})

	it('searches inside one chat', async () => {
		expect((await search({ query: 'drive', chat: k.group })).items.map((m: { id: string }) => m.id)).toEqual([k.m.drive])
		expect((await search({ query: 'drive', chat: k.ann })).items).toEqual([])
	})

	it('cuts a long text to an excerpt around the first word found, and messages.get has all of it', async () => {
		const [hit] = (await search({ query: 'needle' })).items
		expect(hit).toMatchObject({ id: k.m.long, isExcerpt: true, chatName: 'Trip planning', from: { name: 'Bob P' } })
		expect(hit.text).toMatch(/^….*needle.*…$/s)
		expect(hit.text.length).toBe(TEXT_BOUND + 2)
		const whole = await json(await get(ACCOUNT, `/messages/${k.m.long}`))
		expect(whole.item.text).toBe(LONG_TEXT)
		expect(whole.item).not.toHaveProperty('isExcerpt')
	})

	it('centres an excerpt on the word the index matched, not on letters inside another word', async () => {
		const account = 'read-search-excerpt'
		const text = `This starts the café talk. ${'The trip needs a plan before anyone books. '.repeat(80)}The needle is here, at the cafe. ${'Then we all go home. '.repeat(120)}`
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			insertMessage(sql, { chatId: ensureChat(sql, [BOB], 1).row.id, waId: 'EXCERPT', fromMe: false, ts: T as EpochMs, kind: 'text', text, source: 'live' })
		})
		for (const query of ['is needle', 'NEEDLE']) {
			const [hit] = (await json(await post(account, '/messages/search', { query }))).items
			expect(hit.text).toMatch(/^….*The needle is here.*…$/s)
		}
	})

	it('reads words and never FTS5 syntax', async () => {
		for (const query of ['"', 'picnic OR NEAR(', 'text:picnic', '* -', '^picnic', "'; DROP TABLE messages; --", 'chat_id:1']) {
			const res = await post(ACCOUNT, '/messages/search', { query })
			expect(res.status).toBe(200)
		}
		expect((await search({ query: '!!! ... ???' })).items).toEqual([])
		expect((await search({ query: 'picnic OR drive' })).items).toEqual([])
	})

	it('pages with its cursor while new matches arrive', async () => {
		const account = 'read-search-arrive'
		const own = await seedReadAccount(account)
		const ask = async (cursor?: string) => json(await post(account, '/messages/search', { query: 'picnic', limit: 1, cursor }))
		const first = await ask()
		expect(first.items.map((m: { id: string }) => m.id)).toEqual([own.m.quoting])
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			insertMessage(new Sql(state.storage), { chatId: parseChatKey(own.ann) as ChatId, waId: 'NEWPICNIC', fromMe: false, ts: (T + 30_000) as EpochMs, kind: 'text', text: 'one more picnic', source: 'live' })
		})
		const second = await ask(first.nextCursor)
		expect(second.items.map((m: { id: string }) => m.id)).toEqual([own.m.reply])
		const third = await ask(second.nextCursor)
		expect(third.items.map((m: { id: string }) => m.id)).toEqual([own.m.hello])
		expect(third.nextCursor).toBeNull()
	})

	it('answers not_found for an unknown chat and for a cursor from another list', async () => {
		for (const chat of ['chat_9999', 'bogus']) {
			const res = await post(ACCOUNT, '/messages/search', { query: 'picnic', chat })
			expect(res.status).toBe(404)
			expect(await res.json()).toEqual(failure('not_found', 'there is no such chat: take the id from a chat list or a search result'))
		}
		const listed = await json(await get(ACCOUNT, `/chats/${k.ann}/messages?limit=1`))
		const res = await post(ACCOUNT, '/messages/search', { query: 'picnic', cursor: listed.nextCursor })
		expect(res.status).toBe(404)
	})

	it.each([[{}], [{ query: '' }], [{ query: 7 }], [{ query: 'x'.repeat(1_001) }], [{ query: 'a', limit: 0 }], [{ query: 'a', limit: 201 }], [{ query: 'a', limit: '5' }], [{ query: 'a', chat: 5 }]])('refuses %j', async (body) => {
		const res = await post(ACCOUNT, '/messages/search', body)
		expect(res.status).toBe(400)
		expect((await json(res)).error.code).toBe('params')
	})

	it('takes the words in the body only: the query string has no place for them', async () => {
		const res = await post(ACCOUNT, '/messages/search?query=picnic', { query: 'picnic' })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'this route takes no query parameters'))
	})
})

describe('GET /messages/:message', () => {
	it('returns one message with its chat', async () => {
		const body = await json(await get(ACCOUNT, `/messages/${k.m.quoting}`))
		expect(body.syncedAt).toBe(iso(SYNCED_AT))
		expect(body.item).toMatchObject({ id: k.m.quoting, chat: k.ann, chatName: 'Ann Example', text: 'which picnic?', quoted: { id: k.m.hello } })
		expect(body.item.reactions).toEqual([
			{ emoji: '👍', by: { jid: ANN_LID, name: 'Ann Example' }, time: iso(T + 7_500) },
			{ emoji: '❤️', by: { me: true }, time: iso(T + 7_600) },
		])
	})

	it('names each reactor, from either form of the person, with the time', async () => {
		expect((await json(await get(ACCOUNT, `/messages/${k.m.hello}`))).item.reactions).toEqual([
			{ emoji: '😂', by: { jid: ANN, name: 'Ann Example' }, time: iso(T + 500) }, // a one-to-one reaction names its reactor in remoteJid, and the contact answers to either form
			{ emoji: '🙏', by: {} }, // one with no key and no time; the empty reaction after it was a removal and is not shown
		])
	})

	it('counts the reactions of a list per emoji, most first, says whether the owner is among them, and names them only in messages.get', async () => {
		const account = 'read-reaction-counts'
		const id = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			const chatId = ensureChat(sql, [GROUP], 1).row.id
			const row = insertMessage(sql, { chatId, waId: 'R', fromMe: false, ts: T as EpochMs, kind: 'text', text: 'lunch at the picnic tables', senderJid: BOB, source: 'live' })
			const by = (participant: string | null, text: string, at: number) => ({ key: participant === null ? { remoteJid: GROUP, fromMe: true, id: `R${at}` } : { remoteJid: GROUP, fromMe: false, participant, id: `R${at}` }, text, senderTimestampMs: T + at })
			setMessageReactions(sql, chatId, 'R', [by(ANN_LID, '❤️', 1), by(BOB, '👍', 2), by(STRANGER_LID, '👍', 3), by(null, '👍', 4), by(CY, '', 5)])
			return messageKey(row.id)
		})
		const counted = [{ emoji: '👍', count: 3, byMe: true }, { emoji: '❤️', count: 1 }]
		expect((await json(await post(account, '/messages/search', { query: 'picnic' }))).items[0].reactions).toEqual(counted)
		const listed = await json(await get(account, `/chats/${(await json(await get(account, '/chats'))).items[0].id}/messages`))
		expect(listed.items[0].reactions).toEqual(counted)
		expect((await json(await get(account, `/messages/${id}`))).item.reactions.map((r: { emoji: string; by: { me?: true } }) => [r.emoji, r.by.me === true])).toEqual([['❤️', false], ['👍', false], ['👍', false], ['👍', true]])
	})

	it('carries what a page leaves out: the media size and nothing for what is absent', async () => {
		expect((await json(await get(ACCOUNT, `/messages/${k.m.photo}`))).item).toEqual({ id: k.m.photo, chat: k.ann, chatName: 'Ann Example', time: iso(T + 6_000), from: { jid: ANN_LID, name: 'Ann Example' }, kind: 'image', text: 'the park gate', media: { mime: 'image/jpeg', size: 2_048 } })
	})

	it.each([['msg_1'], ['msg_0'], ['msg_x'], ['chat_1'], ['search'], ['msg_99999999999999999999']])('answers not_found for %s, and never quotes it', async (id) => {
		const res = await get(ACCOUNT, `/messages/${id}`)
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found', 'there is no such message: take the id from a message list, a search result or the inbox'))
	})
})

describe('GET /contacts', () => {
	it('lists contacts oldest stored first', async () => {
		expect(await json(await get(ACCOUNT, '/contacts'))).toEqual({
			items: [
				{ pn: ANN, lid: ANN_LID, name: 'Ann Example', chat: k.ann },
				{ pn: BOB, lid: null, name: 'Bob P', chat: k.bob },
				{ pn: CY, lid: null, name: 'Cy Shop', chat: k.empty },
				{ pn: null, lid: STRANGER_LID, name: null, chat: null }, // no chat holds this one
			],
			nextCursor: null,
			syncedAt: iso(SYNCED_AT),
		})
	})

	it('pages with its cursor, and refuses one from another list', async () => {
		const first = await json(await get(ACCOUNT, '/contacts?limit=2'))
		expect(first.items.map((contact: { name: string | null }) => contact.name)).toEqual(['Ann Example', 'Bob P'])
		const second = await json(await get(ACCOUNT, `/contacts?limit=2&cursor=${first.nextCursor}`))
		expect(second.items.map((contact: { name: string | null }) => contact.name)).toEqual(['Cy Shop', null])
		expect(second.nextCursor).toBeNull()
		const chats = await json(await get(ACCOUNT, '/chats?limit=1'))
		expect((await get(ACCOUNT, `/contacts?cursor=${chats.nextCursor}`)).status).toBe(404)
	})
})
