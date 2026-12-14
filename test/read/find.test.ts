import { beforeAll, describe, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { addTransactionCapability } from 'baileys'
import { LIDMappingStore } from 'baileys/lib/Signal/lid-mapping.js'
import { Sql } from '../../src/db/sql'
import { MAX_NAME_WORDS, findByName } from '../../src/read/find'
import { ensureChat, updateChat } from '../../src/store/chats'
import { upsertContact } from '../../src/store/contacts'
import { chatKey } from '../../src/store/ids'
import type { ChatId } from '../../src/store/types'
import { AuthStore } from '../../src/wa/auth-store'
import { ANN, ANN_LID, BOB, GROUP } from '../fixtures/events'
import { silentLogger } from '../silent-logger'
import { CY, get, iso, post, seedReadAccount, T } from './fixture'
import type { Seeded } from './fixture'

const ACCOUNT = 'read-find'
let k: Seeded

beforeAll(async () => {
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

const json = async (res: Response): Promise<any> => res.json() // a response body is whatever the route sent
const find = async (account: string, name: string, extra: object = {}) => {
	const res = await post(account, '/chats/find', { name, ...extra })
	expect(res.status).toBe(200)
	return json(res)
}
const chatsOf = (body: { people: { chat: string | null }[] }) => body.people.map((person) => person.chat)
const inAccount = <T>(account: string, body: (sql: Sql) => T | Promise<T>): Promise<T> => runInDurableObject(env.ACCOUNT.getByName(account), (_instance, state) => body(new Sql(state.storage)))

describe('POST /chats/find', () => {
	it('finds a person by the name the owner saved, with the chat to read, and a group by its subject', async () => {
		expect(await find(ACCOUNT, 'ann')).toEqual({ people: [{ pn: ANN, lid: ANN_LID, name: 'Ann Example', chat: k.ann }], groups: [], syncedAt: iso(T + 60_000) })
		expect(await find(ACCOUNT, 'trip')).toMatchObject({
			people: [], // a group is no one's contact
			groups: [{ id: k.group, jid: GROUP, kind: 'group', name: 'Trip planning', lastMessageAt: iso(T + 13_000), unreadCount: 0, archived: false, pinned: false }],
		})
	})

	it('finds a person by any of the names held for them, shows the best one, and says which matched when it is another', async () => {
		expect(await find(ACCOUNT, 'annie')).toMatchObject({ people: [{ name: 'Ann Example', chat: k.ann, matchedName: 'Annie' }] })
		for (const name of ['example', 'Ann Example']) expect((await find(ACCOUNT, name)).people).toEqual([{ pn: ANN, lid: ANN_LID, name: 'Ann Example', chat: k.ann }])
		expect(await find(ACCOUNT, 'cy shop')).toMatchObject({ people: [{ pn: CY, name: 'Cy Shop', chat: k.empty }] }) // a verified business name
		expect(await find(ACCOUNT, 'bob')).toMatchObject({ people: [{ pn: BOB, name: 'Bob P', chat: k.bob }] }) // a name the person gave WhatsApp
	})

	it('reads each word as the start of a word of the name, in any order, with case ignored', async () => {
		for (const name of ['EXAMPLE ann', 'an', '  ANN  ']) expect(chatsOf(await find(ACCOUNT, name))).toEqual([k.ann])
		expect((await find(ACCOUNT, 'plan TRIP')).groups).toHaveLength(1)
		for (const name of ['nn', 'ann examples', 'ann bob', 'xample']) expect(await find(ACCOUNT, name)).toMatchObject({ people: [], groups: [] }) // the middle of a word, a word not there, a word of another person
	})

	it('finds nothing, with no row read, for a name with no word in it', async () => {
		for (const name of ['   ', '!!! ... ---']) expect(await find(ACCOUNT, name)).toEqual({ people: [], groups: [], syncedAt: iso(T + 60_000) })
		expect(await inAccount(ACCOUNT, (sql) => (findByName(sql, '!!!', 50), sql.counts.read))).toBe(0)
	})

	it('ignores the accents and the case of Latin letters, and not the marks of other scripts', async () => {
		const account = 'read-find-accents'
		await inAccount(account, (sql) => {
			upsertContact(sql, { jids: ['97531246804444@lid', '15550004444@s.whatsapp.net'], savedName: 'Zoë Müller' }, 1) // both forms and no chat
			upsertContact(sql, { jids: ['15550005555@s.whatsapp.net'], savedName: 'שלום דנה' }, 1)
		})
		for (const name of ['zoe muller', 'ZOË', 'müller zoë']) expect(await find(account, name)).toMatchObject({ people: [{ name: 'Zoë Müller' }] })
		expect(await find(account, 'דנה')).toMatchObject({ people: [{ name: 'שלום דנה' }] })
	})

	it('puts a person matched by a saved name before one matched by the name they chose, then the newest chat first, and a person with no chat last among equals', async () => {
		const account = 'read-find-order'
		const chats = await inAccount(account, (sql) => {
			upsertContact(sql, { jids: ['15550001001@s.whatsapp.net'], pushName: 'Mom' }, 1) // anyone can call themselves this
			upsertContact(sql, { jids: ['15550001002@s.whatsapp.net'], savedName: 'Mom' }, 1)
			upsertContact(sql, { jids: ['15550001003@s.whatsapp.net'], pushName: 'Mom Too' }, 1)
			upsertContact(sql, { jids: ['15550001004@s.whatsapp.net'], pushName: 'Mommy' }, 1) // no chat
			const chat = (jid: string, at: number) => {
				const id = ensureChat(sql, [jid], 1).row.id
				updateChat(sql, id, { lastMessageAt: at }, 1)
				return chatKey(id)
			}
			return { pushed: chat('15550001001@s.whatsapp.net', T + 9), saved: chat('15550001002@s.whatsapp.net', T), older: chat('15550001003@s.whatsapp.net', T + 5) }
		})
		const body = await find(account, 'mom')
		expect(body.people.map((person: { chat: string | null; name: string }) => [person.chat, person.name])).toEqual([
			[chats.saved, 'Mom'],
			[chats.pushed, 'Mom'],
			[chats.older, 'Mom Too'],
			[null, 'Mommy'],
		])
		expect(chatsOf(await find(account, 'mom', { limit: 1 }))).toEqual([chats.saved])
	})

	it('lists a person with two contact rows once, with both forms, whether the chat joins them or only the mapping Baileys keeps does', async () => {
		const account = 'read-find-split'
		const chats = await inAccount(account, async (sql) => {
			const mappings = new LIDMappingStore(addTransactionCapability(new AuthStore(sql).keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), silentLogger)
			await mappings.storeLIDPNMappings([{ lid: '97531246807777@lid', pn: '15550007777@s.whatsapp.net' }])
			upsertContact(sql, { jids: ['15550006666@s.whatsapp.net'], pushName: 'Dana Pushy' }, 1) // learned before the mapping: two rows, never merged
			upsertContact(sql, { jids: ['97531246806666@lid'], savedName: 'Dana Saved' }, 1)
			upsertContact(sql, { jids: ['15550007777@s.whatsapp.net'], pushName: 'Dana Nochat' }, 1) // no chat holds either row, only the mapping joins them
			upsertContact(sql, { jids: ['97531246807777@lid'], pushName: 'Dana Lid' }, 1)
			return { split: chatKey(ensureChat(sql, ['97531246806666@lid', '15550006666@s.whatsapp.net'], 1).row.id) }
		})
		const body = await find(account, 'dana')
		expect(body.people).toEqual([
			{ pn: '15550006666@s.whatsapp.net', lid: '97531246806666@lid', name: 'Dana Saved', chat: chats.split },
			{ pn: '15550007777@s.whatsapp.net', lid: '97531246807777@lid', name: 'Dana Nochat', chat: null },
		])
		expect(await find(account, 'pushy')).toMatchObject({ people: [{ name: 'Dana Saved', matchedName: 'Dana Pushy', chat: chats.split }] })
		expect(await find(account, 'lid')).toMatchObject({ people: [{ name: 'Dana Nochat', matchedName: 'Dana Lid', chat: null }] }) // the row that matched brings its partner
	})

	it('joins a contact row with one form to the chat of its other form, through the mapping Baileys keeps', async () => {
		const account = 'read-find-mapped-chat'
		const chat = await inAccount(account, async (sql) => {
			const mappings = new LIDMappingStore(addTransactionCapability(new AuthStore(sql).keys, silentLogger, { maxCommitRetries: 1, delayBetweenTriesMs: 0 }), silentLogger)
			await mappings.storeLIDPNMappings([{ lid: '97531246803030@lid', pn: '15550003030@s.whatsapp.net' }])
			upsertContact(sql, { jids: ['97531246803030@lid'], savedName: 'Gil Lidonly' }, 1)
			return chatKey(ensureChat(sql, ['15550003030@s.whatsapp.net'], 1).row.id) // the chat holds only the phone number, so only the mapping joins it to the row
		})
		expect((await find(account, 'gil')).people).toEqual([{ pn: '15550003030@s.whatsapp.net', lid: '97531246803030@lid', name: 'Gil Lidonly', chat }])
	})

	it('lists a person once when the same person holds two chats, under the newer', async () => {
		const account = 'read-find-two-chats'
		const chats = await inAccount(account, (sql) => {
			upsertContact(sql, { jids: ['97531246808888@lid', '15550008888@s.whatsapp.net'], savedName: 'Eve Twice' }, 1)
			const byLid = ensureChat(sql, ['97531246808888@lid'], 1).row.id
			const byPn = sql.all<{ id: number }>("INSERT INTO chats (jid, kind, updated_at) VALUES ('15550008888@s.whatsapp.net', 'dm', 1) RETURNING id")[0]?.id as ChatId // a split: one row per form, as an old store can hold
			updateChat(sql, byLid, { lastMessageAt: T }, 1)
			updateChat(sql, byPn, { lastMessageAt: T + 1 }, 1)
			return { newer: chatKey(byPn) }
		})
		expect(chatsOf(await find(account, 'eve'))).toEqual([chats.newer])
	})

	it('finds a person by the name WhatsApp gave the chat when no contact holds it, and a group by the subject of its stored details', async () => {
		const account = 'read-find-chatname'
		await inAccount(account, (sql) => {
			const { row } = ensureChat(sql, ['15550009999@s.whatsapp.net'], 1)
			updateChat(sql, row.id, { name: 'Zed Plumber' }, 1)
			const group = ensureChat(sql, [GROUP], 1).row.id
			updateChat(sql, group, { groupMeta: { subject: 'Only In Details', description: null, owner: null, addressingMode: null, participants: [] } }, 1) // no name of its own: the stored subject names it
		})
		expect(await find(account, 'plumber')).toMatchObject({ people: [{ pn: '15550009999@s.whatsapp.net', lid: null, name: 'Zed Plumber' }], groups: [] })
		expect(await find(account, 'details')).toMatchObject({ people: [], groups: [{ jid: GROUP, name: 'Only In Details' }] })
		await inAccount(account, (sql) => upsertContact(sql, { jids: ['97531246805555@lid'], savedName: 'Hila Hidden' }, 1)) // known only by a LID, and no mapping
		expect((await find(account, 'hila')).people).toEqual([{ pn: null, lid: '97531246805555@lid', name: 'Hila Hidden', chat: null }])
	})

	it(`reads at most ${MAX_NAME_WORDS} words`, async () => {
		expect(chatsOf(await find(ACCOUNT, `${'ann '.repeat(MAX_NAME_WORDS)}zzz`))).toEqual([k.ann]) // the ninth word is not read
		expect(await find(ACCOUNT, `${'ann '.repeat(MAX_NAME_WORDS - 1)}zzz`)).toMatchObject({ people: [] })
	})

	it.each([[{}], [{ name: 5 }], [{ name: '' }], [{ name: 'a'.repeat(201) }], [{ name: 'Ann', limit: 201 }], [{ name: 'Ann', phone: '15550001111' }]])('refuses %j', async (body) => {
		const res = await post(ACCOUNT, '/chats/find', body)
		expect(res.status).toBe(400)
		expect(JSON.stringify(await res.json())).not.toMatch(/Ann|aaa|1555/)
	})

	it('takes no name in the URL, and the lookup by phone takes no name', async () => {
		expect((await post(ACCOUNT, '/chats/find?name=Ann', {})).status).toBe(400)
		expect((await post(ACCOUNT, '/chats/lookup', { name: 'Ann' })).status).toBe(400)
	})

	it('gives a person the chat id in contacts.list too', async () => {
		const body = await json(await get(ACCOUNT, '/contacts?limit=2'))
		expect(body.items.map((contact: { chat: string | null }) => contact.chat)).toEqual([k.ann, k.bob])
	})
})
