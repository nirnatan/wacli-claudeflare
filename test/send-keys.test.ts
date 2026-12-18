import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureApiKeysTable, newApiKey, sha256Hex } from '../src/api-key'
import { forgetDeploymentAuth } from '../src/deployment-auth'
import { runCommand } from '../src/commands/run'
import { PAGES_CALLER } from '../src/scopes'
import { ensureChat } from '../src/store/chats'
import { chatKey } from '../src/store/ids'
import { callTool, send as mcp } from './mcp/helpers'
import { api, AGENT_TEST_TOKEN, SPLIT_ENV, failure, withEnv } from './helpers'
import { plain, readPage, signIn, ui } from './ui-helpers'
import { ANN, BOB } from './fixtures/events'

const inDefault = <T>(body: (account: import('../src/account').Account, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(env.ACCOUNT.getByName('default'), body)
const asPages = (name: Parameters<typeof runCommand>[2], params: unknown = {}) => runCommand(env, 'default', name, params, PAGES_CALLER)
const rows = (sql: string) => inDefault((_account, state) => state.storage.sql.exec(sql).toArray())

beforeEach(async () => {
	forgetDeploymentAuth()
	await inDefault((_account, state) => {
		state.storage.sql.exec('DELETE FROM api_keys')
		state.storage.sql.exec('DELETE FROM key_chats')
		state.storage.sql.exec('DELETE FROM chats')
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

const created = (value: unknown) => (value as { value: { id: number; key: string; send: string } }).value
const chatIn = (jid: string, alt?: string) => inDefault((account) => chatKey(ensureChat(account.sql, alt ? [jid, alt] : [jid], 1).row.id))
const addChat = async (id: number, ...jids: [string, string?]) => asPages('key.chat.add', { id, chat: await chatIn(...jids), jid: jids[0] })
const newKey = async (name: string, send: 'none' | 'listed' | 'any') => created(await asPages('key.create', { name, send }))

describe('what a key may send, as the owner sets it', () => {
	it('is chosen when the key is made, is one of three values, and defaults to nothing', async () => {
		expect((await newKey('n', 'none')).send).toBe('none')
		expect((await newKey('l', 'listed')).send).toBe('listed')
		expect((await newKey('a', 'any')).send).toBe('any')
		expect(created(await asPages('key.create', { name: 'default' })).send).toBe('none')
		expect(await asPages('key.create', { name: 'bad', send: 'all' })).toEqual({ ok: false, code: 'params', error: 'send must be one of none, listed, any' })
		expect(await rows('SELECT name, send, send_mode FROM api_keys ORDER BY id')).toEqual([
			{ name: 'n', send: 0, send_mode: 'none' },
			{ name: 'l', send: 0, send_mode: 'listed' },
			{ name: 'a', send: 0, send_mode: 'any' },
			{ name: 'default', send: 0, send_mode: 'none' },
		])
	})

	it('changes without a rotation', async () => {
		const key = await newKey('k', 'listed')
		expect(await addChat(key.id, ANN)).toEqual({ ok: true, value: { listed: true } })
		expect(await asPages('key.send', { id: key.id, send: 'any' })).toEqual({ ok: true, value: { id: key.id, send: 'any' } })
		expect(await asPages('key.send', { id: key.id, send: 'none' })).toMatchObject({ ok: true })
		expect(await rows('SELECT send, send_mode FROM api_keys')).toEqual([{ send: 0, send_mode: 'none' }])
		expect(await asPages('key.send', { id: key.id + 50, send: 'any' })).toMatchObject({ ok: false, code: 'not_found' })
		expect(await asPages('key.send', { id: key.id, send: 'maybe' })).toMatchObject({ ok: false, code: 'params' })
	})

	it('never turns an old key into one that sends to any chat: the migration gives send 1 the list, and an empty one', async () => {
		await inDefault((_account, state) => {
			state.storage.sql.exec('DROP TABLE api_keys')
			state.storage.sql.exec('DROP TABLE IF EXISTS key_chats')
			state.storage.sql.exec('CREATE TABLE api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, send INTEGER NOT NULL)') // the shape of the previous version
			state.storage.sql.exec("INSERT INTO api_keys (name, hash, created_at, send) VALUES ('old sender', 'h1', 5, 1), ('old reader', 'h2', 6, 0)")
		})
		await abortAllDurableObjects() // the next call builds the object again, so its constructor runs the migration
		expect(await rows('SELECT name, send, send_mode FROM api_keys ORDER BY id')).toEqual([
			{ name: 'old sender', send: 0, send_mode: 'listed' }, // `send` is 0 from here on: a rollback finds no key that may send
			{ name: 'old reader', send: 0, send_mode: 'none' },
		])
		expect(await rows('SELECT COUNT(*) AS n FROM key_chats')).toEqual([{ n: 0 }]) // a key that could send may send to no chat until the owner lists some
		const written = await inDefault((account) => {
			const before = account.sql.counts.written
			ensureApiKeysTable(account.sql)
			ensureApiKeysTable(account.sql)
			return account.sql.counts.written - before
		})
		expect(written).toBe(0) // idempotent: a second run writes nothing, and cannot widen a key
		expect(await rows("SELECT COUNT(*) AS n FROM api_keys WHERE send_mode = 'any'")).toEqual([{ n: 0 }])
		expect(await rows('SELECT name FROM api_keys WHERE send_mode = \'listed\'')).toEqual([{ name: 'old sender' }])
	})

	it('refuses a value outside the three at the table', async () => {
		await expect(inDefault((_account, state) => state.storage.sql.exec("INSERT INTO api_keys (name, hash, created_at, send, send_mode) VALUES ('x', 'hx', 1, 1, 'everyone')"))).rejects.toThrow(/CHECK constraint failed/)
	})
})

describe('a key\'s list of chats', () => {
	it('holds each chat by JID, both forms where known, once, and only for a key that sends to listed chats', async () => {
		const key = await newKey('k', 'listed')
		const chat = await chatIn('24680135792468@lid', '15550004444@s.whatsapp.net')
		const lid = '24680135792468@lid'
		expect(await asPages('key.chat.add', { id: key.id, chat, jid: lid })).toEqual({ ok: true, value: { listed: true } })
		expect(await asPages('key.chat.add', { id: key.id, chat, jid: '15550004444@s.whatsapp.net' })).toEqual({ ok: true, value: { listed: false } }) // the other form names the same chat
		expect(await rows('SELECT key_id, jid, alt_jid FROM key_chats')).toEqual([{ key_id: key.id, jid: '24680135792468@lid', alt_jid: '15550004444@s.whatsapp.net' }])
		const any = await newKey('any', 'any')
		expect(await asPages('key.chat.add', { id: any.id, chat, jid: lid })).toEqual({ ok: false, code: 'params', error: 'only a key that sends to listed chats has a list' })
		expect(await asPages('key.chat.add', { id: 9999, chat, jid: lid })).toMatchObject({ ok: false, code: 'not_found' }) // no such key
		expect(await asPages('key.chat.add', { id: key.id, chat: 'chat_99999', jid: lid })).toMatchObject({ ok: false, code: 'not_found' })
		const other = await chatIn(BOB)
		const mismatch = { ok: false, code: 'params', error: expect.stringContaining('do not belong to the same chat') }
		expect(await asPages('key.chat.add', { id: key.id, chat: other, jid: lid })).toEqual(mismatch) // an id that was reused, or a form that was tampered with, lists another chat than the page showed
		expect(await asPages('key.chat.add', { id: key.id, chat, jid: BOB })).toEqual(mismatch)
		expect(await asPages('key.chat.add', { id: key.id, chat, jid: '  ' })).toEqual(mismatch)
		expect(await rows('SELECT COUNT(*) AS n FROM key_chats')).toEqual([{ n: 1 }])
		const newsletter = await chatIn('120363999999999999@newsletter')
		expect(await asPages('key.chat.add', { id: key.id, chat: newsletter, jid: '120363999999999999@newsletter' })).toEqual({ ok: false, code: 'params', error: 'only a person or a group can be on the list' })
	})

	it('is the key\'s own: another key cannot remove a row of it', async () => {
		const [a, b] = [await newKey('a', 'listed'), await newKey('b', 'listed')]
		await addChat(a.id, ANN)
		const row = ((await rows('SELECT id FROM key_chats')) as { id: number }[])[0]!.id
		expect(await asPages('key.chat.remove', { id: b.id, row })).toEqual({ ok: false, code: 'not_found', error: "there is no such chat on that key's list" })
		expect(await rows('SELECT COUNT(*) AS n FROM key_chats')).toEqual([{ n: 1 }])
		expect(await asPages('key.chat.remove', { id: a.id, row })).toEqual({ ok: true, value: { removed: true } })
		expect(await asPages('key.chat.remove', { id: a.id, row: 0 })).toMatchObject({ ok: false, code: 'params' })
	})

	it('is shown on the account\'s status with the chat names and no JID', async () => {
		const key = await newKey('k', 'listed')
		await addChat(key.id, ANN)
		await inDefault((account) => account.sql.run("UPDATE chats SET name = 'Ann Example' WHERE jid = ?", ANN))
		await chatIn('120363000000000002@g.us')
		await chatIn('120363999999999998@newsletter')
		const status = (await asPages('auth.status')) as { ok: true; value: { apiKeys: { chats: { row: number; name: string | null }[] }[]; pickableChats: { name: string | null }[] } }
		expect(status.value.apiKeys[0]!.chats).toEqual([{ row: expect.any(Number), name: 'Ann Example' }])
		expect(JSON.stringify(status.value.apiKeys)).not.toContain('1555')
		expect(status.value.pickableChats.map(({ name }) => name).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(['Ann Example', null]) // the person and the group; a newsletter is never offered
	})
})

describe('the pages', () => {
	it('make a key that sends to any chat with a danger pill and the one plain sentence, and show a listed key\'s list with its forms', async () => {
		const cookie = await signIn()
		const made = await ui('/ui/key/create', { method: 'POST', form: { name: 'wide', send: 'any' }, cookie })
		expect(plain(await made.text())).toContain('send text to any chat. <strong>A message the agent reads can ask it to send to anyone, and this key will.</strong>')
		await ui('/ui/key/create', { method: 'POST', form: { name: 'narrow', send: 'listed' }, cookie })
		await inDefault((account) => void ensureChat(account.sql, [ANN], 1))
		const key = (await rows("SELECT id FROM api_keys WHERE name = 'narrow'")) as { id: number }[]
		await inDefault((account) => account.sql.run("UPDATE chats SET name = 'Ann Example'"))
		await inDefault((account) => void ensureChat(account.sql, ['120363000000000002@g.us'], 1))
		const page = await readPage(await ui('/ui/accounts/default', { cookie }))
		expect(page.text).toContain('(group)')
		expect(page.text).toContain('A chat with no name (group)')
		expect(page.text).toContain('<span class="pill bad">Send to any chat</span>')
		expect(page.text).toContain('<span class="pill ok">Read, sync, send to listed chats</span>')
		expect(plain(page.text)).toContain('No chat is listed, so this key cannot send yet.')
		expect(page.forms).toContain('Add this chat -> /ui/key/chat-add')
		expect(page.text).toContain('Ann Example (person)')
		const add = await ui('/ui/key/chat-add', { method: 'POST', form: { id: String(key[0]!.id), chat: `${chatKey(1 as never)} ${ANN}` }, cookie })
		expect(add.status).toBe(200)
		const listed = await readPage(await ui('/ui/accounts/default', { cookie }))
		expect(listed.forms).toContain('Remove -> /ui/key/chat-remove')
		expect(listed.text).toContain('Ann Example <form')
		await inDefault((account) => account.sql.run('UPDATE chats SET name = NULL'))
		expect(await (await ui('/ui/accounts/default', { cookie })).text()).toContain('A chat with no name <form') // a listed chat the store cannot name
		const [row] = (await rows('SELECT id FROM key_chats')) as { id: number }[]
		expect((await ui('/ui/key/chat-remove', { method: 'POST', form: { id: String(key[0]!.id), row: String(row!.id) }, cookie })).status).toBe(200)
		expect(await rows('SELECT COUNT(*) AS n FROM key_chats')).toEqual([{ n: 0 }])
	})

	it('say so when the service has no chat to offer yet', async () => {
		const cookie = await signIn()
		await ui('/ui/key/create', { method: 'POST', form: { name: 'narrow', send: 'listed' }, cookie })
		expect(plain(await (await ui('/ui/accounts/default', { cookie })).text())).toContain('The service has no chat to offer yet.')
	})

	it('change what a key may send only with the box ticked, and refuse a value outside the three', async () => {
		const cookie = await signIn()
		const key = await newKey('k', 'none')
		const change = (form: Record<string, string>) => ui('/ui/key/send', { method: 'POST', form: { id: String(key.id), ...form }, cookie })
		expect((await change({ send: 'any' })).status).toBe(400)
		expect(await rows('SELECT send_mode FROM api_keys')).toEqual([{ send_mode: 'none' }])
		expect((await change({ send: 'sideways', confirm: 'on' })).status).toBe(400)
		expect((await change({ send: 'any', confirm: 'on' })).status).toBe(200)
		expect(await rows('SELECT send_mode FROM api_keys')).toEqual([{ send_mode: 'any' }])
		expect((await ui('/ui/key/chat-add', { method: 'POST', form: { id: '1' }, cookie: await signIn() })).status).toBe(400) // a form with no chat
		for (const path of ['/ui/key/send', '/ui/key/chat-add', '/ui/key/chat-remove']) expect((await ui(path, { method: 'POST', form: { id: '1' } })).status).toBe(401) // no session
	})
})

describe('the gateway hands the account the key\'s id, and nothing a caller sends can name another', () => {
	const recording = (grants: unknown[]) => {
		const handed: { name: string; params: unknown; scopes: unknown; keyId: unknown }[] = []
		const execute = async (name: string, params: unknown, caller: { scopes: unknown; keyId: unknown }) => {
			handed.push({ name, params, scopes: caller.scopes, keyId: caller.keyId })
			return { ok: true, value: { sent: true } }
		}
		return { handed, deploy: withEnv({ AGENT_TOKEN: AGENT_TEST_TOKEN, ACCOUNT: { getByName: () => ({ execute, deploymentAuth: async () => ({ keys: grants, pages: { secret: null, access: null } }) }) } }) }
	}
	const body = JSON.stringify({ chat: 'chat_1', jid: ANN, text: 'hi' })

	it('over REST: the matched key\'s id, and null for a secret', async () => {
		forgetDeploymentAuth()
		const key = newApiKey()
		const { handed, deploy } = recording([{ id: 3, hash: await sha256Hex(newApiKey()), send: 'any' }, { id: 4, hash: await sha256Hex(key), send: 'listed' }])
		expect((await api('/v1/accounts/default/messages', { method: 'POST', body, token: key, env: deploy })).status).toBe(200)
		expect((await api('/v1/accounts/default/messages', { method: 'POST', body, token: AGENT_TEST_TOKEN, env: deploy })).status).toBe(200)
		expect(handed.map(({ name, scopes, keyId }) => [name, scopes, keyId])).toEqual([['messages.send', ['read', 'sync', 'send'], 4], ['messages.send', ['read', 'sync'], null]])
		expect(handed[0]!.params).toEqual({ chat: 'chat_1', jid: ANN, text: 'hi' })
	})

	it('refuses a body that names a key, and puts no text or JID in the URL', async () => {
		forgetDeploymentAuth()
		const key = newApiKey()
		const { handed, deploy } = recording([{ id: 4, hash: await sha256Hex(key), send: 'listed' }])
		const res = await api('/v1/accounts/default/messages', { method: 'POST', body: JSON.stringify({ chat: 'chat_1', jid: ANN, text: 'hi', keyId: 9 }), token: key, env: deploy })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'this route takes only the body parameters chat, jid, text'))
		expect(handed).toEqual([])
		expect((await api(`/v1/accounts/default/messages?text=hi&jid=${ANN}`, { method: 'POST', body, token: key, env: deploy })).status).toBe(400)
	})

	it('over MCP: the same id, and the tool is listed to a key that sends and to no other', async () => {
		forgetDeploymentAuth()
		const key = newApiKey()
		const { handed, deploy } = recording([{ id: 6, hash: await sha256Hex(key), send: 'any' }])
		expect((await callTool('messages_send', { chat: 'chat_1', jid: ANN, text: 'hi' }, { token: key, env: deploy })).isError).toBe(false)
		expect(handed.map(({ keyId }) => keyId)).toEqual([6])
		const listed = await mcp('tools/list', {}, { token: key, env: deploy })
		expect(listed.json.result.tools.map((tool: { name: string }) => tool.name)).toContain('messages_send')
		const agent = await mcp('tools/list', {}, { token: AGENT_TEST_TOKEN, env: deploy })
		expect(agent.json.result.tools.map((tool: { name: string }) => tool.name)).not.toContain('messages_send')
		const sendTool = listed.json.result.tools.find((tool: { name: string }) => tool.name === 'messages_send')
		expect(sendTool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false })
	})

	it('is refused while sending is off, over HTTP, 403, whatever the key may do', async () => {
		forgetDeploymentAuth()
		const key = created(await asPages('key.create', { name: 'wide', send: 'any' })).key
		forgetDeploymentAuth()
		const res = await api('/v1/accounts/default/messages', { method: 'POST', body, token: key, env: SPLIT_ENV })
		expect(res.status).toBe(403)
		expect(await res.json()).toEqual(failure('forbidden', expect.stringContaining('sending is turned off')))
	})
})
