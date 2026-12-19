import { env } from 'cloudflare:workers'
import { abortAllDurableObjects, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_KEY_SHAPE, ensureApiKeysTable, generatedKey, MAX_API_KEYS, newApiKey, sha256Hex } from '../src/api-key'
import type { KeyGrant } from '../src/api-key'
import { AUTH_CACHE_MS as KEY_CACHE_MS, AuthLookupFailed as KeyLookupFailed, FAILED_LOOKUP_MS, forgetDeploymentAuth as forgetStoredKey } from '../src/deployment-auth'
import { holdsASecret } from '../src/auth'
import { runCommand } from '../src/commands/run'
import { AGENT_SCOPES, PAGES_CALLER, SEND_KEY_SCOPES } from '../src/scopes'
import type { Caller } from '../src/scopes'
import type { SendMode } from '../src/scopes'
import { claims, jwks, makeSigner, sign, stubCerts } from './access-helpers'
import type { Signer } from './access-helpers'
import { AGENT_CALLER, AGENT_TEST_TOKEN, API, api, captureLogs, keyScopes, SAME, scopesOf, SHARED, SPLIT_ENV, TOO_SHORT, withEnv } from './helpers'
import type { LoggedLine } from './helpers'
import { plain as pagePlain, readPage, signIn, ui } from './ui-helpers'
import { accountPage, newKeyPage, sendAvailability } from '../src/ui/views'

const KEY_IN_PAGE = /wa_[A-Za-z0-9_-]{43}/

type KeyCommand = 'key.create' | 'key.rotate' | 'key.revoke'
const asKeyHolder = (name: KeyCommand, params: unknown = {}, caller: Caller = PAGES_CALLER) => runCommand(env, 'default', name, params, caller)
const inDefault = <T>(body: (account: import('../src/account').Account, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(env.ACCOUNT.getByName('default'), body)
const storedRows = () => inDefault((_account, state) => state.storage.sql.exec('SELECT * FROM api_keys ORDER BY id').toArray())
const grants = async () => (await env.ACCOUNT.getByName('default').deploymentAuth()).keys
const status = async () => ((await runCommand(env, 'default', 'auth.status', {}, PAGES_CALLER)) as { ok: true; value: { apiKeys: { id: number; name: string; createdAt: string; send: string; chats: unknown[] }[] } }).value.apiKeys

beforeEach(async () => {
	forgetStoredKey()
	await inDefault((_account, state) => void state.storage.sql.exec('DELETE FROM api_keys'))
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

let counter = 0
interface Made {
	readonly key: string
	readonly id: number
	readonly name: string
}

/** Makes a key on the page, the way the owner does, and reads it from the one response that shows it. */
async function generate(cookie: string, form: Record<string, string> = {}, deploy?: Env): Promise<string> {
	return (await make(cookie, form, deploy)).key
}

async function make(cookie: string, form: Record<string, string> = {}, deploy?: Env): Promise<Made> {
	const name = form.name ?? `agent ${++counter}`
	const res = await ui('/ui/key/create', { method: 'POST', form: { name, ...form }, cookie }, deploy)
	expect(res.status).toBe(200)
	const key = KEY_IN_PAGE.exec(await res.text())?.[0]
	expect(key).toMatch(API_KEY_SHAPE)
	const row = (await status()).find((k) => k.name === name.trim())
	return { key: key as string, id: row?.id as number, name: name.trim() }
}

const chats = (token: string, deploy?: Env) => api('/v1/accounts/key-walk/chats', { token, env: deploy })

describe('the key', () => {
	it('is wa_ and 43 base64url characters, different every time, and its hash is hex', async () => {
		const [a, b] = [newApiKey(), newApiKey()]
		expect(a).toMatch(API_KEY_SHAPE)
		expect(a).not.toBe(b)
		expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
	})

	it.each(['', 'wa_', `wa_${'a'.repeat(42)}`, `wa_${'a'.repeat(44)}`, `xx_${'a'.repeat(43)}`, `wa_${'a'.repeat(42)}+`, `wa_${'a'.repeat(42)}=`])('does not take %j for a key', (value) => {
		expect(API_KEY_SHAPE.test(value)).toBe(false)
	})
})

describe('making, rotating and revoking on the pages', () => {
	it('shows a new key once, named, in the response, and nowhere else', async () => {
		const cookie = await signIn()
		const res = await ui('/ui/key/create', { method: 'POST', form: { name: 'Claude Code' }, cookie })
		expect(res.status).toBe(200)
		expect([res.headers.get('Location'), res.headers.get('Set-Cookie'), res.headers.get('Cache-Control')]).toEqual([null, null, 'no-store'])
		const text = await res.text()
		const key = KEY_IN_PAGE.exec(text)?.[0] as string
		expect(text).toContain('Claude Code')
		expect(text).toContain('shown once')
		expect(text).toContain('--token-file')
		expect(text).toContain('/v1/accounts/default/mcp')
		expect(text).toContain('cannot send')
		expect(text).toContain('Your other keys are not changed.')
		const account = pagePlain(await (await ui('/ui/accounts/default', { cookie })).text())
		expect(account).not.toContain(key)
		expect(account).toMatch(/Claude Code<\/h3><span class="pill ok">Read and sync<\/span><\/div>\s*<p class="muted">Made \d{4}-\d{2}-\d{2} \d\d:\d\d UTC\. It can read and sync, and cannot send\./)
		const stored = await storedRows()
		expect(JSON.stringify(stored)).not.toContain(key) // only the hash is kept
		expect(stored).toEqual([{ id: expect.any(Number), name: 'Claude Code', hash: await sha256Hex(key), created_at: expect.any(Number), send: 0, send_mode: 'none' }])
	})

	it('is accepted as a bearer in a shared and a split deploy, with read and sync', async () => {
		const key = await generate(await signIn())
		for (const deploy of [SHARED, SPLIT_ENV]) {
			expect((await chats(key, deploy)).status).toBe(200)
			expect(await scopesOf(deploy, key)).toEqual(['read', 'sync'])
		}
	})

	it('keeps several keys working side by side', async () => {
		const cookie = await signIn()
		const keys = [await make(cookie), await make(cookie), await make(cookie)]
		for (const { key } of keys) expect((await chats(key)).status).toBe(200)
		expect(new Set(keys.map(({ key }) => key)).size).toBe(3)
		const page = pagePlain(await (await ui('/ui/accounts/default', { cookie })).text())
		for (const { name } of keys) expect(page).toContain(name)
		expect(page).toContain('3 of 20')
	})

	it('rotates one key: its old secret is refused at once, the new one works, and the others, the name and the send choice stay', async () => {
		const cookie = await signIn()
		const sender = await make(cookie, { send: 'listed' })
		const other = await make(cookie)
		const res = await ui('/ui/key/rotate', { method: 'POST', form: { id: String(sender.id), confirm: 'on' }, cookie })
		expect(res.status).toBe(200)
		expect(res.headers.get('Cache-Control')).toBe('no-store')
		const text = await res.text()
		const fresh = KEY_IN_PAGE.exec(text)?.[0] as string
		expect(text).toContain(sender.name)
		expect(text).toContain('Its earlier secret stops working within 30 seconds.')
		expect(text).toContain('send text to the chats listed below')
		expect(fresh).not.toBe(sender.key)
		expect((await chats(sender.key)).status).toBe(401)
		expect(await scopesOf(SPLIT_ENV, fresh)).toEqual(['read', 'sync', 'send'])
		expect((await chats(other.key)).status).toBe(200)
		expect((await status()).map(({ id, name }) => [id, name])).toEqual([[sender.id, sender.name], [other.id, other.name]])
	})

	it('revokes one key and leaves the others working; revoking it again is not found', async () => {
		const cookie = await signIn()
		const [a, b] = [await make(cookie), await make(cookie)]
		const refused = await ui('/ui/key/revoke', { method: 'POST', form: { id: String(a.id) }, cookie })
		expect(refused.status).toBe(400)
		expect(await refused.text()).toContain('Tick the box to confirm')
		expect((await chats(a.key)).status).toBe(200)
		const res = await ui('/ui/key/revoke', { method: 'POST', form: { id: String(a.id), confirm: 'on' }, cookie })
		expect(res.status).toBe(200)
		expect((await readPage(res)).title).toBe('Key revoked')
		expect((await chats(a.key)).status).toBe(401)
		expect((await chats(b.key)).status).toBe(200)
		expect((await ui('/ui/key/revoke', { method: 'POST', form: { id: String(a.id), confirm: 'on' }, cookie })).status).toBe(404)
		expect(await (await ui('/ui/accounts/default', { cookie })).text()).not.toContain(a.name)
	})

	it('does not rotate without the confirmation, and does not show a key', async () => {
		const cookie = await signIn()
		const made = await make(cookie)
		const res = await ui('/ui/key/rotate', { method: 'POST', form: { id: String(made.id) }, cookie })
		expect(res.status).toBe(400)
		const text = await res.text()
		expect(text).not.toMatch(KEY_IN_PAGE)
		expect(text).toContain('Tick the box to confirm that the key stops working.')
		expect(text).toContain('href="/ui/accounts/default"')
		expect((await chats(made.key)).status).toBe(200)
	})

	it('refuses a rotation or a revocation of a key that does not exist, or with no usable id', async () => {
		const cookie = await signIn()
		for (const path of ['/ui/key/rotate', '/ui/key/revoke']) {
			for (const id of ['999999', '', 'abc', '1.5', '-1']) {
				const res = await ui(path, { method: 'POST', form: { id, confirm: 'on' }, cookie })
				expect([path, id, res.status < 500, res.status >= 400]).toEqual([path, id, true, true])
				expect(await res.text()).not.toMatch(KEY_IN_PAGE)
			}
		}
	})

	it('refuses a name that is already used, in any case, without showing a key: a resubmitted form says so', async () => {
		const cookie = await signIn()
		const first = await make(cookie, { name: 'Claude Code' })
		for (const name of ['Claude Code', 'claude code', '  CLAUDE CODE  ']) {
			const res = await ui('/ui/key/create', { method: 'POST', form: { name }, cookie })
			expect(res.status).toBe(409)
			const text = await res.text()
			expect(text).not.toMatch(KEY_IN_PAGE)
			expect(text).toContain('a key with that name already exists')
			expect(text).toContain('href="/ui/accounts/default"')
		}
		expect(await storedRows()).toHaveLength(1)
		expect((await chats(first.key)).status).toBe(200)
	})

	it('refuses the 21st key and says to revoke one', async () => {
		const cookie = await signIn()
		for (let i = 0; i < MAX_API_KEYS; i++) await make(cookie, { name: `key ${i}` })
		const full = await ui('/ui/key/create', { method: 'POST', form: { name: 'one too many' }, cookie })
		expect(full.status).toBe(409)
		expect(await full.text()).toContain('there are already 20 keys: revoke one first')
		expect(await storedRows()).toHaveLength(MAX_API_KEYS)
		const page = pagePlain(await (await ui('/ui/accounts/default', { cookie })).text())
		expect(page).toContain('There are 20 keys, the most there can be.')
		expect(page).not.toContain('Make a key')
	})

	it('shows the name as text, never as markup', async () => {
		const cookie = await signIn()
		const name = '<b onclick="x()">&amp;</b>'
		const res = await ui('/ui/key/create', { method: 'POST', form: { name }, cookie })
		const text = await res.text()
		expect(text).not.toContain('<b onclick')
		expect(text).toContain('&lt;b onclick=&quot;x()&quot;&gt;&amp;amp;&lt;/b&gt;')
		const account = await (await ui('/ui/accounts/default', { cookie })).text()
		expect(account).not.toContain('<b onclick')
		expect(account).toContain('&lt;b onclick=&quot;x()&quot;&gt;')
	})

	it('offers the right forms: a new key always, and rotate and revoke with a confirmation for each key', async () => {
		const cookie = await signIn()
		expect((await readPage(await ui('/ui/accounts/default', { cookie }))).forms).toEqual(expect.arrayContaining(['Make a key -> /ui/key/create']))
		await make(cookie)
		await make(cookie)
		const page = await readPage(await ui('/ui/accounts/default', { cookie }))
		expect(page.forms.filter((form) => form === 'Rotate this key -> /ui/key/rotate')).toHaveLength(2)
		expect(page.forms.filter((form) => form === 'Revoke this key -> /ui/key/revoke')).toHaveLength(2)
		expect(page.forms).toContain('Make a key -> /ui/key/create')
		expect(page.text.match(/name="confirm" required/g)).toHaveLength(6) // rotate, revoke and change what it may send, for each of two keys
		expect(page.text.match(/<input type="hidden" name="id" value="\d+">/g)).toHaveLength(6)
		expect(page.text).toContain('stops working within 30 seconds')
	})

	it('shows no key form on another account\'s page, only a link to the default account\'s', async () => {
		const cookie = await signIn()
		await generate(cookie)
		const page = await readPage(await ui('/ui/accounts/other', { cookie }))
		expect(page.forms.filter((form) => form.includes('/ui/key/'))).toEqual([])
		expect(page.text).toContain('belongs to the deployment')
		expect(page.text).toContain('href="/ui/accounts/default"')
	})

	it('says a rotated key\'s earlier secret stops working within 30 seconds, and, in a misconfigured deploy, that the new one will not work yet', async () => {
		const cookie = await signIn()
		const made = await make(cookie)
		const rotate = (deploy?: Env) => ui('/ui/key/rotate', { method: 'POST', form: { id: String(made.id), confirm: 'on' }, cookie }, deploy)
		const text = await (await rotate()).text()
		expect(text).toContain('Its earlier secret stops working within 30 seconds.')
		expect(text).not.toContain('will not work until')
		const broken = await (await rotate(TOO_SHORT)).text()
		expect(broken).toContain('AGENT_TOKEN is shorter than 32 characters, so the API accepts no bearer token until it is replaced. This key will not work until that is fixed.')
		expect(newKeyPage('created', 'n', 'wa_x', 'none', 'https://h.test', { mode: 'misconfigured', problem: 'too-short' }, 'password').text).toContain('AGENT_TOKEN is shorter than 32 characters')
		expect(newKeyPage('created', 'n', 'wa_x', 'none', 'https://h.test', { mode: 'split' }, 'password').text).toContain('just made')
		expect(newKeyPage('created', 'n', 'wa_x', 'none', 'https://h.test', { mode: 'split' }, 'password').text).not.toContain('earlier secret')
	})

	it('refuses a request that did not come from this site, and one with no session', async () => {
		const cookie = await signIn()
		for (const path of ['/ui/key/create', '/ui/key/rotate', '/ui/key/revoke']) {
			for (const init of [{ origin: 'https://evil.test' }, { site: 'cross-site' }, { site: null, origin: null }]) {
				expect((await ui(path, { method: 'POST', form: { name: 'x', id: '1', confirm: 'on' }, cookie, ...init })).status, path).toBe(403)
			}
			expect((await ui(path, { method: 'POST', form: { name: 'x', id: '1', confirm: 'on' } })).status, path).toBe(401)
		}
		expect(await grants()).toEqual([])
	})

	it('answers a GET to the key paths with 404', async () => {
		const cookie = await signIn()
		for (const path of ['/ui/key/create', '/ui/key/rotate', '/ui/key/revoke']) expect((await ui(path, { cookie })).status, path).toBe(404)
	})

	it('works through Cloudflare Access too', async () => {
		const issuer = 'https://apikey.cloudflareaccess.com'
		const aud = 'd'.repeat(64)
		const signer: Signer = await makeSigner('k1')
		stubCerts(issuer, () => jwks(signer))
		const headers = { 'Cf-Access-Jwt-Assertion': await sign({ alg: 'RS256', kid: 'k1' }, claims(issuer, aud, Date.now()), signer.privateKey) }
		const access = withEnv({ ACCESS_TEAM_DOMAIN: 'apikey', ACCESS_AUD: aud })
		const res = await ui('/ui/key/create', { method: 'POST', form: { name: 'via access' }, headers }, access)
		expect(res.status).toBe(200)
		const key = KEY_IN_PAGE.exec(await res.text())?.[0] as string
		expect((await chats(key)).status).toBe(200)
		expect((await ui('/ui/key/create', { method: 'POST', form: { name: 'no token' } }, access)).status).toBe(403)
	})
})

describe('whether a key may send', () => {
	it('is off unless the box is ticked, is its own for each key, and is shown', async () => {
		const cookie = await signIn()
		const plain = await make(cookie)
		const sending = await make(cookie, { send: 'listed' })
		expect(await scopesOf(SPLIT_ENV, plain.key)).toEqual(['read', 'sync'])
		expect(await scopesOf(SPLIT_ENV, sending.key)).toEqual(['read', 'sync', 'send'])
		expect(await grants()).toEqual([{ id: plain.id, hash: await sha256Hex(plain.key), send: 'none' }, { id: sending.id, hash: await sha256Hex(sending.key), send: 'listed' }])
		const page = pagePlain(await (await ui('/ui/accounts/default', { cookie })).text())
		expect(page).toContain('It can read and sync, and cannot send.')
		expect(page).toContain('send text to the chats listed below')
		expect(await (await ui('/ui/key/create', { method: 'POST', form: { name: 'third', send: 'listed' }, cookie })).text()).toContain('send text to the chats listed below')
	})

	it('survives a rotation of the key that has it, and a rotation of another key does not touch it', async () => {
		const cookie = await signIn()
		const sending = await make(cookie, { send: 'listed' })
		const plain = await make(cookie)
		const rotated = KEY_IN_PAGE.exec(await (await ui('/ui/key/rotate', { method: 'POST', form: { id: String(plain.id), confirm: 'on' }, cookie })).text())?.[0] as string
		expect(await scopesOf(SPLIT_ENV, rotated)).toEqual(['read', 'sync'])
		expect(await scopesOf(SPLIT_ENV, sending.key)).toEqual(['read', 'sync', 'send'])
	})

	it('is never carried by the two secrets', async () => {
		await generate(await signIn(), { send: 'listed' })
		for (const deploy of [SHARED, SPLIT_ENV]) {
			for (const token of [API, AGENT_TEST_TOKEN]) expect(await scopesOf(deploy, token)).not.toContain('send')
		}
		expect(SEND_KEY_SCOPES).toEqual(['read', 'sync', 'send'])
		expect(AGENT_SCOPES).not.toContain('send')
	})

	it('shows no keys, and does not fail, for a status from an object still on the previous version', () => {
		const old = { state: { kind: 'unpaired' } as const, sync: undefined as never, pageAuth: { password: null, access: null } } as never
		const text = accountPage('default', old, { mode: 'read-only' }, { mode: 'split' }, 'password', { setBy: null, host: 'h.test' }).text
		expect(text).toContain('No key has been made.')
	})

	it('names the warning, and says when the deploy is read only', () => {
		const key = (send: SendMode) => [{ id: 1, name: 'n', createdAt: '2026-12-17T00:00:00.000Z', send, chats: [] }]
		const pageStatus = (send: SendMode) => ({ state: { kind: 'unpaired' } as const, sync: undefined as never, apiKeys: key(send), pickableChats: [], pageAuth: { password: null, access: null } })
		const VIEW = { setBy: null, host: 'h.test' } as const
		const none = accountPage('default', pageStatus('none'), { mode: 'read-only' }, { mode: 'split' }, 'password', VIEW).text 
		expect(none).toContain('This deploy is read only')
		expect(none).toContain('can try to instruct it')
		expect(sendAvailability({ mode: 'read-only' })).toMatchObject({ text: expect.stringContaining('This deploy is read only') })
		expect(sendAvailability({ mode: 'read-send' })).toBe(false)
		const open = accountPage('default', pageStatus('listed'), { mode: 'read-send' }, { mode: 'split' }, 'password', VIEW).text
		expect(open).toContain('send text to the chats listed below')
		expect(newKeyPage('rotated', 'n', 'wa_x', 'listed', 'https://h.test', { mode: 'split' }, 'access').text).toContain('send text to the chats listed below')
		expect(newKeyPage('rotated', 'n', 'wa_x', 'listed', 'https://h.test', { mode: 'split' }, 'access').text).toContain('<div class="keybox"><div class="keybar"><span>API key</span><button type="button" class="pill" data-copy="api-key" hidden>Copy</button></div><p class="key" id="api-key">wa_x</p></div>')
	})
})

/** A deploy whose default account answers the gateway's question with `keys`, and any command with success. */
const keyStub = (keys: () => Promise<KeyGrant[]>): Env =>
	withEnv({ AGENT_TOKEN: AGENT_TEST_TOKEN, ACCOUNT: { getByName: () => ({ deploymentAuth: async () => ({ keys: await keys(), pages: { secret: null, access: null } }), execute: async () => ({ ok: true, value: {} }) }) } })

describe('what a key-shaped bearer costs', () => {
	const counting = (answer: KeyGrant[]) => {
		const calls = { n: 0 }
		return { calls, deploy: keyStub(async () => (calls.n++, answer)) }
	}
	const shaped = newApiKey()
	const stored = async (send: boolean): Promise<KeyGrant> => ({ id: 7, hash: await sha256Hex(shaped), send: send ? 'listed' : 'none' })

	it('makes no object call for a bearer that does not have the key\'s shape', async () => {
		const { calls, deploy } = counting([])
		for (const token of ['nope', '', API, AGENT_TEST_TOKEN, `wa_${'a'.repeat(42)}`]) expect(await scopesOf(deploy, token)).toEqual(token === AGENT_TEST_TOKEN ? AGENT_SCOPES : [])
		expect(calls.n).toBe(0)
	})

	it('makes one call for many requests, absence included, and asks again after the cache expires', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const { calls, deploy } = counting([])
		for (let i = 0; i < 20; i++) expect((await chats(shaped, deploy)).status).toBe(401)
		expect(calls.n).toBe(1)
		vi.advanceTimersByTime(KEY_CACHE_MS - 1)
		await chats(shaped, deploy)
		expect(calls.n).toBe(1)
		vi.advanceTimersByTime(1)
		await chats(shaped, deploy)
		expect(calls.n).toBe(2)
	})

	it('shares one call between requests that arrive together', async () => {
		const { calls, deploy } = counting([])
		await Promise.all(Array.from({ length: 10 }, () => holdsASecret(deploy, shaped)))
		expect(calls.n).toBe(1)
	})

	it('holds what the key may do with its hash', async () => {
		for (const [send, scopes] of [[false, ['read', 'sync']], [true, ['read', 'sync', 'send']]] as const) {
			forgetStoredKey()
			expect(await keyScopes(counting([await stored(send)]).deploy, shaped)).toEqual(scopes)
		}
		forgetStoredKey()
		expect(await keyScopes(counting([await stored(true)]).deploy, newApiKey())).toEqual([]) // a key-shaped bearer that is not the key
	})

	it('grants send only for a setting this version knows and a whole id: the previous version\'s answer is a key that reads', async () => {
		const hash = await sha256Hex(shaped)
		for (const grant of [{ hash, send: false }, { hash, send: true }, { hash, send: 'any' }, { id: 5, hash, send: 'everyone' }, { id: 1.5, hash, send: 'any' }, { id: 5, hash, send: 'none' }]) {
			forgetStoredKey()
			expect(await keyScopes(counting([grant as never]).deploy, shaped), JSON.stringify(grant)).toEqual(['read', 'sync'])
		}
		for (const send of ['listed', 'any']) {
			forgetStoredKey()
			expect(await generatedKey(counting([{ id: 5, hash, send } as never]).deploy, shaped)).toEqual({ scopes: ['read', 'sync', 'send'], keyId: 5 })
		}
	})

	it('gives each key its own scopes whichever place it holds among 20', async () => {
		const others = await Promise.all(Array.from({ length: 19 }, async (): Promise<KeyGrant> => ({ id: 100, hash: await sha256Hex(newApiKey()), send: 'none' })))
		for (const position of [0, 7, 19]) {
			for (const send of [false, true]) {
				forgetStoredKey()
				const list = [...others]
				list.splice(position, 0, await stored(send))
				expect([position, await keyScopes(counting(list).deploy, shaped)]).toEqual([position, send ? ['read', 'sync', 'send'] : ['read', 'sync']])
			}
		}
	})

	it('treats an answer without keys, as an object still on the previous version gives, as no key: the 401, not a failure', async () => {
		const old = withEnv({ AGENT_TOKEN: AGENT_TEST_TOKEN, ACCOUNT: { getByName: () => ({ deploymentAuth: async () => ({ key: { hash: 'x', send: false }, pages: { secret: null, access: null } }) }) } })
		expect(await keyScopes(old, shaped)).toEqual([])
		expect((await chats(shaped, old)).status).toBe(401)
	})

	it('does not let one key\'s send choice reach another', async () => {
		const other = newApiKey()
		const list: KeyGrant[] = [{ id: 8, hash: await sha256Hex(other), send: 'listed' }, await stored(false)]
		expect(await keyScopes(counting(list).deploy, shaped)).toEqual(['read', 'sync'])
		forgetStoredKey()
		expect(await keyScopes(counting(list).deploy, other)).toEqual(['read', 'sync', 'send'])
	})

	it('drops the cache of the isolate that rotated, and a call in flight cannot put the old answer back', async () => {
		const resolvers: ((grants: KeyGrant[]) => void)[] = []
		const deploy = keyStub(() => new Promise<KeyGrant[]>((resolve) => resolvers.push(resolve)))
		const slow = keyScopes(deploy, shaped)
		forgetStoredKey() // a rotation lands while the old answer is on its way
		const fresh = keyScopes(deploy, shaped)
		expect(resolvers).toHaveLength(2)
		resolvers[1]?.([]) // the new answer first, the old one after it
		expect(await fresh).toEqual([])
		resolvers[0]?.([await stored(true)])
		expect(await slow).toEqual(['read', 'sync', 'send']) // that request had asked before the change
		expect(await keyScopes(deploy, shaped)).toEqual([])
		expect(resolvers).toHaveLength(2)
	})
})

describe('a key lookup that fails', () => {
	const TEXT = 'the key could not be checked; try again shortly'
	const shaped = newApiKey // each bearer is a different key-shaped string
	const failing = () => {
		const state = { calls: 0, fail: true }
		const deploy = keyStub(async () => {
			state.calls++
			if (state.fail) throw new Error('object lost')
			return []
		})
		return { state, deploy }
	}
	const unexpected = (lines: LoggedLine[]) => lines.filter((line) => line.kind === 'unexpected')

	it('costs one object call and one error line in FAILED_LOOKUP_MS however many bearers ask, and answers the rest with a fixed message', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const lines = captureLogs()
		const { state, deploy } = failing()
		const burst = await Promise.all(Array.from({ length: 10 }, () => chats(shaped(), deploy)))
		expect(burst.map((res) => res.status)).toEqual(Array(10).fill(500))
		expect(await burst[0]?.json()).toEqual({ error: { code: 'internal', message: TEXT } })
		for (let i = 0; i < 20; i++) expect((await chats(shaped(), deploy)).status).toBe(500)
		expect([state.calls, unexpected(lines)]).toEqual([1, [{ kind: 'unexpected', surface: 'api', outcome: 'error', error: { code: 'internal', message: 'object lost' } }]])
		vi.advanceTimersByTime(FAILED_LOOKUP_MS - 1)
		await chats(shaped(), deploy)
		expect(state.calls).toBe(1)
		vi.advanceTimersByTime(1)
		await chats(shaped(), deploy)
		expect([state.calls, unexpected(lines).length]).toEqual([2, 2]) // one more lookup, one more line
	})

	it('is asked again after the window, and a recovery is cached like any answer', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		captureLogs()
		const { state, deploy } = failing()
		expect((await chats(shaped(), deploy)).status).toBe(500)
		state.fail = false
		vi.advanceTimersByTime(FAILED_LOOKUP_MS)
		expect((await chats(shaped(), deploy)).status).toBe(401)
		expect((await chats(shaped(), deploy)).status).toBe(401)
		expect(state.calls).toBe(2)
	})

	it('answers the version route with the same fixed message', async () => {
		captureLogs()
		const { deploy } = failing()
		const res = await api('/v1/version', { token: shaped(), env: deploy })
		expect([res.status, await res.json()]).toEqual([500, { error: { code: 'internal', message: TEXT } }])
	})

	it('keeps the lookup\'s own error out of the answer and writes it once', async () => {
		const lines = captureLogs()
		const { deploy } = failing()
		const text = await (await chats(shaped(), deploy)).text()
		expect(text).not.toContain('object lost')
		expect(unexpected(lines)).toHaveLength(1)
		expect(new KeyLookupFailed().message).toBe(TEXT)
	})

	it('leaves the newer call in place when an older one fails after a rotation', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		captureLogs()
		const rejections: ((error: Error) => void)[] = []
		const deploy = keyStub(() => new Promise<KeyGrant[]>((_resolve, reject) => rejections.push(reject)))
		const stale = keyScopes(deploy, shaped())
		forgetStoredKey()
		const fresh = keyScopes(deploy, shaped())
		rejections[0]?.(new Error('lost'))
		await expect(stale).rejects.toThrow(KeyLookupFailed)
		vi.advanceTimersByTime(FAILED_LOOKUP_MS + 1) // the old failure's window is over, the newer call's has not begun
		const joined = keyScopes(deploy, shaped())
		expect(rejections).toHaveLength(2) // the newer call was not forgotten, so this request joined it
		rejections[1]?.(new Error('lost too'))
		await expect(fresh).rejects.toThrow(KeyLookupFailed)
		await expect(joined).rejects.toThrow(KeyLookupFailed)
	})
})


describe('every auth mode', () => {
	it('takes the key in shared and split, and refuses it, saying only why, in a misconfigured deploy', async () => {
		const key = await generate(await signIn())
		for (const deploy of [SHARED, SPLIT_ENV]) expect((await api('/v1/version', { token: key, env: deploy })).status).toBe(200)
		for (const deploy of [SAME, TOO_SHORT]) {
			expect(await scopesOf(deploy, key)).toEqual([])
			expect((await chats(key, deploy)).status).toBe(500)
			expect((await api('/v1/version', { token: key, env: deploy })).status).toBe(200) // the owner reads what is wrong
		}
	})

	it('reports the key in /v1/version as nothing: no token, no hash', async () => {
		const key = await generate(await signIn())
		const text = await (await api('/v1/version', { token: key })).text()
		expect(text).not.toContain(key)
		expect(text).not.toContain(await sha256Hex(key))
	})

	it('does not take the key at the handshake, which is the API token\'s alone', async () => {
		const key = await generate(await signIn())
		expect((await api('/internal/handshake', { token: key })).status).toBe(401)
	})

	it('refuses a key-shaped bearer that is not the key, and a key when none is stored', async () => {
		expect((await chats(newApiKey())).status).toBe(401)
		const key = await generate(await signIn())
		expect((await chats(newApiKey())).status).toBe(401)
		expect((await chats(`${key}x`)).status).toBe(401)
	})
})

describe('the commands', () => {
	const created = (value: unknown) => (value as { value: { id: number; name: string; key: string } }).value

	it('are the pages\': an agent\'s scopes are refused, and the parameters are checked', async () => {
		for (const [name, params] of [['key.create', { name: 'a' }], ['key.rotate', { id: 1 }], ['key.revoke', { id: 1 }]] as const) expect(await asKeyHolder(name, params, AGENT_CALLER)).toMatchObject({ ok: false, code: 'forbidden' })
		expect(await asKeyHolder('key.create', { name: 'a', send: true })).toEqual({ ok: false, code: 'params', error: 'send must be one of none, listed, any' })
		expect(await asKeyHolder('key.create', { name: 'a', other: 1 })).toMatchObject({ ok: false, code: 'params' })
		expect(await asKeyHolder('key.create', {})).toMatchObject({ ok: false, code: 'params', error: 'name is required' })
		expect(await asKeyHolder('key.create', { name: 1 })).toEqual({ ok: false, code: 'params', error: 'name must be text' })
		expect(await asKeyHolder('key.rotate', { id: 'x' })).toEqual({ ok: false, code: 'params', error: 'id must be a number' })
		expect(await asKeyHolder('key.rotate', { id: 1.5 })).toEqual({ ok: false, code: 'params', error: 'id must be a whole number' })
		expect(await asKeyHolder('key.revoke', { id: 0 })).toEqual({ ok: false, code: 'params', error: 'id must be a key id' })
		expect(await asKeyHolder('key.revoke', {})).toMatchObject({ ok: false, code: 'params' })
	})

	it('check the name: trimmed, 1 to 40 characters, no control or invisible characters', async () => {
		expect(await asKeyHolder('key.create', { name: '   ' })).toEqual({ ok: false, code: 'params', error: 'name is required' })
		expect(await asKeyHolder('key.create', { name: 'x'.repeat(41) })).toEqual({ ok: false, code: 'params', error: 'name must be at most 40 characters' })
		expect(await asKeyHolder('key.create', { name: 'a\nb' })).toEqual({ ok: false, code: 'params', error: 'name must not hold control or invisible characters' })
		expect(await asKeyHolder('key.create', { name: 'a\u0000b' })).toMatchObject({ ok: false, code: 'params' })
		for (const hidden of ['a\u200Bb', 'a\u202Eb', 'a\u2028b', 'a\u2029b']) expect([hidden, await asKeyHolder('key.create', { name: hidden })]).toEqual([hidden, expect.objectContaining({ ok: false, code: 'params' })]) // zero-width, bidi, line and paragraph separators
		expect(await asKeyHolder('key.create', { name: `  ${'x'.repeat(40)}  ` })).toMatchObject({ ok: true, value: { name: 'x'.repeat(40) } })
		expect(await asKeyHolder('key.create', { name: 'ünï 🙂' })).toMatchObject({ ok: true, value: { name: 'ünï 🙂' } })
		expect(await storedRows()).toHaveLength(2)
	})

	it('create a key and return it once, with its id, name, time and send', async () => {
		const first = await asKeyHolder('key.create', { name: 'Claude', send: 'listed' })
		expect(first).toEqual({ ok: true, value: { id: expect.any(Number), name: 'Claude', key: expect.stringMatching(API_KEY_SHAPE), createdAt: expect.stringMatching(/Z$/), send: 'listed' } })
		expect(await grants()).toEqual([{ id: created(first).id, hash: await sha256Hex(created(first).key), send: 'listed' }])
		expect(JSON.stringify(await status())).not.toContain(created(first).key)
	})

	it('refuse a name that is used and a 21st key, in words that quote nothing the caller sent', async () => {
		await asKeyHolder('key.create', { name: 'Same Name' })
		const refused = await asKeyHolder('key.create', { name: 'same name' })
		expect(refused).toEqual({ ok: false, code: 'conflict', error: 'a key with that name already exists' })
		expect(JSON.stringify(refused)).not.toMatch(API_KEY_SHAPE)
		expect(JSON.stringify(refused).toLowerCase()).not.toContain('same name')
		for (let i = 1; i < MAX_API_KEYS; i++) await asKeyHolder('key.create', { name: `k${i}` })
		expect(await asKeyHolder('key.create', { name: 'one more' })).toEqual({ ok: false, code: 'conflict', error: 'there are already 20 keys: revoke one first' })
		expect(await storedRows()).toHaveLength(MAX_API_KEYS)
	})

	it('let one of three creations of one name that arrive together win, whichever finishes its hash first', async () => {
		const results = await Promise.all([asKeyHolder('key.create', { name: 'Race' }), asKeyHolder('key.create', { name: 'Race' }), asKeyHolder('key.create', { name: 'Race' })])
		expect(results.map((result) => (result.ok ? 'ok' : result.code)).sort()).toEqual(['conflict', 'conflict', 'ok'])
		expect(await grants()).toEqual([{ id: created(results.find((result) => result.ok)).id, hash: await sha256Hex(created(results.find((result) => result.ok)).key), send: 'none' }])
	})

	it('rotate a key: a new secret and time, the same id, name and send; an unknown id is not found', async () => {
		const made = created(await asKeyHolder('key.create', { name: 'Rotated', send: 'listed' }))
		const before = (await storedRows())[0] as { created_at: number }
		await new Promise((resolve) => setTimeout(resolve, 5))
		const rotated = await asKeyHolder('key.rotate', { id: made.id })
		expect(rotated).toEqual({ ok: true, value: { id: made.id, name: 'Rotated', key: expect.stringMatching(API_KEY_SHAPE), createdAt: expect.stringMatching(/Z$/), send: 'listed' } })
		expect(created(rotated).key).not.toBe(made.key)
		expect(await grants()).toEqual([{ id: made.id, hash: await sha256Hex(created(rotated).key), send: 'listed' }])
		expect(((await storedRows())[0] as { created_at: number }).created_at).toBeGreaterThan(before.created_at)
		expect(await asKeyHolder('key.rotate', { id: made.id + 100 })).toEqual({ ok: false, code: 'not_found', error: 'there is no such key: take the id from the keys listed on the account page' })
		expect(await grants()).toHaveLength(1)
	})

	it('never give a revoked key\'s id to the next key, so an old tab\'s Revoke cannot reach it', async () => {
		const old = created(await asKeyHolder('key.create', { name: 'Old' }))
		await asKeyHolder('key.revoke', { id: old.id })
		const next = created(await asKeyHolder('key.create', { name: 'New' }))
		expect(next.id).toBeGreaterThan(old.id)
		expect(await asKeyHolder('key.revoke', { id: old.id })).toMatchObject({ ok: false, code: 'not_found' })
		expect(await grants()).toHaveLength(1)
	})

	it('revoke a key, and say not found for one that is gone', async () => {
		const [a, b] = [created(await asKeyHolder('key.create', { name: 'A' })), created(await asKeyHolder('key.create', { name: 'B' }))]
		expect(await asKeyHolder('key.revoke', { id: a.id })).toEqual({ ok: true, value: { revoked: true } })
		expect(await grants()).toEqual([{ id: b.id, hash: await sha256Hex(b.key), send: 'none' }])
		expect(await asKeyHolder('key.revoke', { id: a.id })).toMatchObject({ ok: false, code: 'not_found' })
	})

	it('write what they write and read what they read, pinned', async () => {
		const counts = await inDefault(async (account) => {
			const step = async (run: () => unknown) => {
				const before = account.sql.counts
				await run()
				const after = account.sql.counts
				return { written: after.written - before.written, read: after.read - before.read }
			}
			const out: Record<string, { written: number; read: number }> = {}
			out.check0 = await step(() => account.deploymentAuth())
			let id = 0
			out.create = await step(async () => void (id = (((await account.execute('key.create', { name: 'one' }, PAGES_CALLER)) as { value: { id: number } }).value.id)))
			out.refused = await step(() => account.execute('key.create', { name: 'one' }, PAGES_CALLER))
			out.check1 = await step(() => account.deploymentAuth())
			out.rotate = await step(() => account.execute('key.rotate', { id }, PAGES_CALLER))
			for (let i = 1; i < MAX_API_KEYS; i++) await account.execute('key.create', { name: `k${i}` }, PAGES_CALLER)
			out.refusedFull = await step(() => account.execute('key.create', { name: 'more' }, PAGES_CALLER))
			out.check20 = await step(() => account.deploymentAuth())
			out.status20 = await step(() => account.execute('auth.status', {}, PAGES_CALLER))
			out.revoke = await step(() => account.execute('key.revoke', { id }, PAGES_CALLER))
			out.revokeAgain = await step(() => account.execute('key.revoke', { id }, PAGES_CALLER))
			return out
		})
		expect(counts).toEqual({
			check0: { written: 0, read: 2 }, // the keys' scan finds nothing and the engine counts it, and the pages' sign-in row
			create: { written: 4, read: 3 }, // one read more than before send_mode, measured; the row, its two unique indexes and the id counter, which a reused id would cost an old tab's Revoke; reads: the id it returns, and the name's index
			refused: { written: 0, read: 1 }, // the name's index entry
			check1: { written: 0, read: 2 },
			rotate: { written: 2, read: 2 }, // the row and the hash's index entry
			refusedFull: { written: 0, read: 20 }, // the count and the name's lookup
			check20: { written: 0, read: 21 }, // a row each, and the pages' sign-in row
			status20: { written: 0, read: 21 }, // a row each: the page reads the list from this call, so it makes no second one
			revoke: { written: 1, read: 2 },
			revokeAgain: { written: 0, read: 2 }, // the lookup and the engine's count of a scan that found nothing
		})
	})

	it('are reported by auth.status of the default account, oldest first, as ISO times and never a hash; another account holds none', async () => {
		expect(await status()).toEqual([])
		await asKeyHolder('key.create', { name: 'Older', send: 'listed' })
		await asKeyHolder('key.create', { name: 'Newer' })
		expect(await status()).toEqual([
			{ id: expect.any(Number), name: 'Older', createdAt: expect.stringMatching(/Z$/), send: 'listed', chats: [] },
			{ id: expect.any(Number), name: 'Newer', createdAt: expect.stringMatching(/Z$/), send: 'none', chats: [] },
		])
		expect(await runCommand(env, 'key-elsewhere', 'auth.status', {}, PAGES_CALLER)).toMatchObject({ ok: true, value: { apiKeys: [] } })
		expect(JSON.stringify(await runCommand(env, 'default', 'auth.status', {}, PAGES_CALLER))).not.toContain('hash')
		expect(await runCommand(env, 'default', 'auth.status', {}, AGENT_CALLER)).toMatchObject({ ok: false, code: 'forbidden' })
	})

	it('fail on the page as a failure page that links to the default account', async () => {
		const cookie = await signIn()
		const failing = (code: string, error: string): Env => withEnv({ ACCOUNT: { getByName: () => ({ execute: async () => ({ ok: false, code, error }) }) } })
		for (const [path, form] of [['/ui/key/create', { name: 'x' }], ['/ui/key/rotate', { id: '1', confirm: 'on' }], ['/ui/key/revoke', { id: '1', confirm: 'on' }]] as const) {
			const res = await ui(path, { method: 'POST', form, cookie }, failing('internal', 'broke'))
			expect([path, res.status]).toEqual([path, 500])
			expect(await res.text()).toContain('href="/ui/accounts/default"')
		}
	})
})

describe('the previous version\'s one key', () => {
	const KNOWN = newApiKey()
	const seed = async (rows: { hash: string; send: number }[]) => {
		await inDefault((_account, state) => {
			state.storage.sql.exec('DROP TABLE IF EXISTS api_key')
			state.storage.sql.exec('CREATE TABLE api_key (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, created_at INTEGER NOT NULL, send INTEGER NOT NULL)')
			for (const row of rows) state.storage.sql.exec('INSERT INTO api_key (id, hash, created_at, send) VALUES (1, ?, 1700000000000, ?)', row.hash, row.send)
			state.storage.sql.exec('DELETE FROM api_keys')
		})
		await abortAllDurableObjects() // the next call builds the object again, so its constructor runs
		forgetStoredKey()
	}
	const tables = () => inDefault((_account, state) => state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name IN ('api_key', 'api_keys')").toArray().map((r) => r.name))

	it.each([[0, ['read', 'sync']], [1, ['read', 'sync', 'send']]] as const)('moves the key (send %i) to api_keys as First key with its hash, time and send, so the same bearer has the same scopes', async (send, scopes) => {
		await seed([{ hash: await sha256Hex(KNOWN), send }])
		expect(await scopesOf(SPLIT_ENV, KNOWN)).toEqual(scopes)
		expect(await storedRows()).toEqual([{ id: expect.any(Number), name: 'First key', hash: await sha256Hex(KNOWN), created_at: 1700000000000, send: 0, send_mode: send === 1 ? 'listed' : 'none' }])
		expect(await tables()).toEqual(['api_keys'])
		expect(await status()).toEqual([{ id: expect.any(Number), name: 'First key', createdAt: '2023-11-14T22:13:20.000Z', send: send === 1 ? 'listed' : 'none', chats: [] }])
	})

	it('writes no row on any later start, and does not bring a revoked key back', async () => {
		await seed([{ hash: await sha256Hex(KNOWN), send: 0 }])
		const [first] = await status()
		expect(await asKeyHolder('key.revoke', { id: first?.id })).toMatchObject({ ok: true })
		await abortAllDurableObjects()
		forgetStoredKey()
		expect(await scopesOf(SPLIT_ENV, KNOWN)).toEqual([])
		expect(await tables()).toEqual(['api_keys'])
		const written = await inDefault((account) => {
			const before = account.sql.counts
			ensureApiKeysTable(account.sql)
			return account.sql.counts.written - before.written
		})
		expect(written).toBe(0)
	})

	it('copies nothing from an empty old table, as a rollback leaves one, and drops it', async () => {
		await seed([])
		expect(await status()).toEqual([])
		expect(await tables()).toEqual(['api_keys'])
	})

	const lateOldKey = (hash: string, send: number) =>
		inDefault((account, state) => {
			state.storage.sql.exec('CREATE TABLE api_key (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, created_at INTEGER NOT NULL, send INTEGER NOT NULL)')
			state.storage.sql.exec('INSERT INTO api_key (id, hash, created_at, send) VALUES (1, ?, 5, ?)', hash, send)
			ensureApiKeysTable(account.sql)
		})

	it('keeps a key the previous version made during a rollback, under its own name, beside the one already moved', async () => {
		await seed([{ hash: await sha256Hex(KNOWN), send: 0 }])
		await asKeyHolder('key.create', { name: 'Later' })
		const rollback = newApiKey()
		await lateOldKey(await sha256Hex(rollback), 1)
		expect((await status()).map(({ name }) => name)).toEqual(['First key', 'Later', 'Key from rollback'])
		expect(await scopesOf(SPLIT_ENV, KNOWN)).toEqual(['read', 'sync'])
		forgetStoredKey()
		expect(await scopesOf(SPLIT_ENV, rollback)).toEqual(['read', 'sync', 'send'])
		expect(await tables()).toEqual(['api_keys'])
	})

	it('numbers the rollback name when that is taken too, whatever the case of the names held', async () => {
		await seed([{ hash: await sha256Hex(KNOWN), send: 0 }])
		await lateOldKey(await sha256Hex(newApiKey()), 0)
		await lateOldKey(await sha256Hex(newApiKey()), 0)
		await asKeyHolder('key.create', { name: 'KEY FROM ROLLBACK 3' })
		await lateOldKey(await sha256Hex(newApiKey()), 0)
		expect((await status()).map(({ name }) => name)).toEqual(['First key', 'Key from rollback', 'Key from rollback 2', 'KEY FROM ROLLBACK 3', 'Key from rollback 4'])
	})
})

describe('what the logs hold', () => {
	it('never has a key, its hash or its name in a log line, through making, using, rotating and revoking', async () => {
		const lines = captureLogs()
		const cookie = await signIn()
		const NAME = 'Zeta-Agent-Label'
		const first = await make(cookie, { name: NAME })
		await chats(first.key)
		await chats(first.key, SHARED)
		await ui('/ui/key/create', { method: 'POST', form: { name: NAME }, cookie }) // refused: the name is taken
		const rotated = KEY_IN_PAGE.exec(await (await ui('/ui/key/rotate', { method: 'POST', form: { id: String(first.id), confirm: 'on' }, cookie })).text())?.[0] as string
		const second = await make(cookie, { name: 'Second-Agent-Label', send: 'listed' })
		await chats(first.key)
		await ui('/ui/key/revoke', { method: 'POST', form: { id: String(second.id), confirm: 'on' }, cookie })
		await chats(second.key)
		const text = JSON.stringify(lines)
		expect(lines.length).toBeGreaterThan(0)
		for (const secret of [first.key, rotated, second.key, await sha256Hex(first.key), await sha256Hex(rotated), await sha256Hex(second.key), NAME, 'Second-Agent-Label']) expect(text).not.toContain(secret)
		expect(lines.filter((line) => line.kind === 'command' && String(line.name).startsWith('key.')).map((line) => `${String(line.name)}:${line.outcome}`)).toEqual(['key.create:ok', 'key.create:error', 'key.rotate:ok', 'key.create:ok', 'key.revoke:ok'])
	})
})
