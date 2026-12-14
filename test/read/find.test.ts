import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { Sql } from '../../src/db/sql'
import { MAX_NAME_WORDS, findByName } from '../../src/read/chats'
import { ensureChat, updateChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'
import { chatKey } from '../../src/store/ids'
import { ANN, ANN_LID, BOB, GROUP } from '../fixtures/events'
import { CY, get, iso, post, seedReadAccount, T } from './fixture'
import type { Seeded } from './fixture'

const ACCOUNT = 'read-find'
let k: Seeded

beforeAll(async () => {
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

const json = async (res: Response): Promise<any> => res.json() // a response body is whatever the route sent
const find = async (account: string, name: string, extra: object = {}) => {
	const res = await post(account, '/chats/lookup', { name, ...extra })
	expect(res.status).toBe(200)
	return json(res)
}
const ids = (body: { items: { id: string }[] }) => body.items.map((chat) => chat.id)

describe('POST /chats/lookup by name', () => {
	it('finds a person by the name the owner saved, with the chat to read, and a group by its subject', async () => {
		const ann = await find(ACCOUNT, 'ann')
		expect(ids(ann)).toEqual([k.ann])
		expect(ann).toMatchObject({ contact: null, contacts: [{ pn: ANN, lid: ANN_LID, name: 'Ann Example', chat: k.ann }] })
		const trip = await find(ACCOUNT, 'trip')
		expect(trip.items).toEqual([{ id: k.group, jid: GROUP, kind: 'group', name: 'Trip planning', lastMessageAt: iso(T + 13_000), unreadCount: 0, archived: false, pinned: false }])
		expect(trip.contacts).toEqual([]) // a group is no one's contact
	})

	it('finds a person by any of the names held for them, and shows the best one', async () => {
		for (const name of ['annie', 'example', 'Ann Example']) expect(await find(ACCOUNT, name)).toMatchObject({ items: [{ id: k.ann, name: 'Ann Example' }], contacts: [{ name: 'Ann Example', chat: k.ann }] })
		expect(await find(ACCOUNT, 'cy shop')).toMatchObject({ items: [{ id: k.empty, name: 'Cy Shop' }], contacts: [{ pn: CY, name: 'Cy Shop', chat: k.empty }] }) // a verified business name
		expect(await find(ACCOUNT, 'bob')).toMatchObject({ contacts: [{ pn: BOB, name: 'Bob P', chat: k.bob }] }) // a name the person gave WhatsApp
	})

	it('reads each word as the start of a word of the name, in any order, with case ignored', async () => {
		for (const name of ['EXAMPLE ann', 'an', '  ANN  ']) expect(ids(await find(ACCOUNT, name))).toEqual([k.ann])
		expect(ids(await find(ACCOUNT, 'plan TRIP'))).toEqual([k.group])
		for (const name of ['nn', 'ann examples', 'ann bob', 'xample']) expect(await find(ACCOUNT, name)).toMatchObject({ items: [], contacts: [] }) // the middle of a word, a word not there, a word of another person
	})

	it('finds nothing, with no row read, for a name with no word in it', async () => {
		for (const name of ['   ', '!!! ... ---']) {
			expect(await find(ACCOUNT, name)).toEqual({ items: [], contact: null, contacts: [], syncedAt: iso(T + 60_000) })
		}
		const read = await runInDurableObject(env.ACCOUNT.getByName(ACCOUNT), (_instance, state) => {
			const sql = new Sql(state.storage)
			findByName(sql, '!!!', 50)
			return sql.counts.read
		})
		expect(read).toBe(0)
	})

	it('ignores the accents and the case of Latin letters, and not the marks of other scripts', async () => {
		const account = 'read-find-accents'
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			upsertContact(sql, { jids: ['15550004444@s.whatsapp.net'], savedName: 'Zoë Müller' }, 1)
			upsertContact(sql, { jids: ['15550005555@s.whatsapp.net'], savedName: 'שלום דנה' }, 1)
		})
		for (const name of ['zoe muller', 'ZOË', 'müller zoë']) expect(await find(account, name)).toMatchObject({ contacts: [{ name: 'Zoë Müller' }] })
		expect(await find(account, 'דנה')).toMatchObject({ contacts: [{ name: 'שלום דנה' }] })
	})

	it('lists a person with no chat, after the people who have one, and a person with two contact rows once, with both forms', async () => {
		const account = 'read-find-people'
		const chats = await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			upsertContact(sql, { jids: ['15550006666@s.whatsapp.net'], pushName: 'Dana Pushy' }, 1) // learned before the mapping: two rows, never merged
			upsertContact(sql, { jids: ['97531246806666@lid'], savedName: 'Dana Saved' }, 1)
			upsertContact(sql, { jids: ['15550007777@s.whatsapp.net'], pushName: 'Dana Nochat' }, 1) // a contact no chat holds
			upsertContact(sql, { jids: ['15550008888@s.whatsapp.net'], pushName: 'Dana Newer' }, 1)
			const split = ensureChat(sql, ['97531246806666@lid', '15550006666@s.whatsapp.net'], 1).row.id
			const newer = ensureChat(sql, ['15550008888@s.whatsapp.net'], 1).row.id
			updateChat(sql, split, { lastMessageAt: T }, 1)
			updateChat(sql, newer, { lastMessageAt: T + 5 }, 1)
			return { split: chatKey(split), newer: chatKey(newer) }
		})
		const body = await find(account, 'dana')
		expect(ids(body)).toEqual([chats.newer, chats.split])
		expect(body.contacts).toEqual([
			{ pn: '15550008888@s.whatsapp.net', lid: null, name: 'Dana Newer', chat: chats.newer },
			{ pn: '15550006666@s.whatsapp.net', lid: '97531246806666@lid', name: 'Dana Saved', chat: chats.split }, // one person, the saved name beating the push name
			{ pn: '15550007777@s.whatsapp.net', lid: null, name: 'Dana Nochat', chat: null },
		])
		const first = await find(account, 'dana', { limit: 1 })
		expect(first.contacts.map((contact: { chat: string }) => contact.chat)).toEqual([chats.newer])
		expect(ids(first)).toEqual([chats.newer])
	})

	it('finds a chat by the name WhatsApp gave it when no contact holds it', async () => {
		const account = 'read-find-chatname'
		await runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => {
			const sql = new Sql(state.storage)
			const { row } = ensureChat(sql, ['15550009999@s.whatsapp.net'], 1)
			updateChat(sql, row.id, { name: 'Zed Plumber' }, 1)
			const group = ensureChat(sql, [GROUP], 1).row.id
			updateChat(sql, group, { groupMeta: { subject: 'Only In Details', description: null, owner: null, addressingMode: null, participants: [] } }, 1) // no name of its own: the stored subject names it
		})
		expect(await find(account, 'plumber')).toMatchObject({ items: [{ name: 'Zed Plumber' }], contacts: [] })
		expect(await find(account, 'details')).toMatchObject({ items: [{ jid: GROUP, name: 'Only In Details' }] })
	})

	it(`reads at most ${MAX_NAME_WORDS} words`, async () => {
		expect(ids(await find(ACCOUNT, `${'ann '.repeat(MAX_NAME_WORDS)}zzz`))).toEqual([k.ann]) // the ninth word is not read
		expect(await find(ACCOUNT, `${'ann '.repeat(MAX_NAME_WORDS - 1)}zzz`)).toMatchObject({ items: [] })
	})

	it.each([
		[{}],
		[{ phone: '15550001111', name: 'Ann' }],
		[{ name: 5 }],
		[{ name: '' }],
		[{ name: 'a'.repeat(201) }],
		[{ name: 'Ann', limit: 201 }],
		[{ name: 'Ann', extra: 1 }],
	])('refuses %j', async (body) => {
		const res = await post(ACCOUNT, '/chats/lookup', body)
		expect(res.status).toBe(400)
		const text = JSON.stringify(await res.json())
		expect(text).not.toMatch(/Ann|aaa/)
	})

	it('says what to give when neither or both are', async () => {
		for (const body of [{}, { phone: '15550001111', name: 'Ann' }]) expect(await json(await post(ACCOUNT, '/chats/lookup', body))).toEqual({ error: { code: 'params', message: 'give exactly one of phone and name' } })
	})

	it('takes no name in the URL', async () => {
		expect((await post(ACCOUNT, '/chats/lookup?name=Ann', {})).status).toBe(400)
	})

	it('gives a person the chat id in contacts.list too', async () => {
		const body = await json(await get(ACCOUNT, '/contacts?limit=2'))
		expect(body.items.map((contact: { chat: string | null }) => contact.chat)).toEqual([k.ann, k.bob])
	})
})
