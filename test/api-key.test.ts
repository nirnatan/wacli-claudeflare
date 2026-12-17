import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/gateway'
import { API_KEY_SHAPE, forgetStoredKey, generatedKeyScopes, KEY_CACHE_MS, newApiKey, sha256Hex } from '../src/api-key'
import type { KeyGrant } from '../src/api-key'
import { bearerScopes, holdsASecret } from '../src/auth'
import { ALL_SCOPES, AGENT_SCOPES, SEND_KEY_SCOPES } from '../src/scopes'
import { claims, jwks, makeSigner, sign, stubCerts } from './access-helpers'
import type { Signer } from './access-helpers'
import { AGENT_TEST_TOKEN, api, captureLogs, SPLIT_ENV, withEnv } from './helpers'
import { readPage, signIn, ui } from './ui-helpers'
import { accountPage, newKeyPage } from '../src/ui/views'

const API = 'test-token'
const SHARED = withEnv({ AGENT_TOKEN: undefined })
const SAME = withEnv({ AGENT_TOKEN: API })
const TOO_SHORT = withEnv({ AGENT_TOKEN: 'short' })
const KEY_IN_PAGE = /wa_[A-Za-z0-9_-]{43}/

const asDefault = <T>(body: (account: Account) => T | Promise<T>) => runInDurableObject(env.ACCOUNT.getByName('default'), (instance: Account) => body(instance))

beforeEach(async () => {
	forgetStoredKey()
	await asDefault((account) => account.execute('key.revoke', {}, ALL_SCOPES))
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

async function generate(cookie: string, form: Record<string, string> = {}, deploy?: Env): Promise<string> {
	const res = await ui('/ui/key/rotate', { method: 'POST', form, cookie }, deploy)
	expect(res.status).toBe(200)
	const key = KEY_IN_PAGE.exec(await res.text())?.[0]
	expect(key).toMatch(API_KEY_SHAPE)
	return key as string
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

describe('generating, rotating and revoking on the pages', () => {
	it('shows the key once, in the response, and nowhere else', async () => {
		const cookie = await signIn()
		const res = await ui('/ui/key/rotate', { method: 'POST', form: {}, cookie })
		expect(res.status).toBe(200)
		expect([res.headers.get('Location'), res.headers.get('Set-Cookie')]).toEqual([null, null])
		const text = await res.text()
		const key = KEY_IN_PAGE.exec(text)?.[0] as string
		expect(text).toContain('shown once')
		expect(text).toContain('--token-file')
		expect(text).toContain('/v1/accounts/default/mcp')
		expect(text).toContain('cannot send')
		const account = await (await ui('/ui/accounts/default', { cookie })).text()
		expect(account).not.toContain(key)
		expect(account).toMatch(/A key was generated \d{4}-\d{2}-\d{2}T[\d:.]+Z\. It can read and sync, and cannot send\./)
		const stored = await asDefault((instance) => instance.sql.all('SELECT * FROM api_key'))
		expect(JSON.stringify(stored)).not.toContain(key) // only the hash is kept
		expect(stored).toEqual([{ id: 1, hash: await sha256Hex(key), created_at: expect.any(Number), send: 0 }])
	})

	it('is accepted as a bearer in a shared and a split deploy, with read and sync', async () => {
		const key = await generate(await signIn())
		for (const deploy of [SHARED, SPLIT_ENV]) {
			expect((await chats(key, deploy)).status).toBe(200)
			expect(await bearerScopes(deploy, key)).toEqual(['read', 'sync'])
		}
	})

	it('replaces the key on a rotation that is confirmed: the old key is refused at once and the new one works', async () => {
		const cookie = await signIn()
		const first = await generate(cookie)
		expect((await chats(first)).status).toBe(200)
		const second = await generate(cookie, { confirm: 'on' })
		expect(second).not.toBe(first)
		expect((await chats(first)).status).toBe(401)
		expect((await chats(second)).status).toBe(200)
	})

	it('does not rotate, and does not show a key, without the confirmation', async () => {
		const cookie = await signIn()
		const first = await generate(cookie)
		const res = await ui('/ui/key/rotate', { method: 'POST', form: {}, cookie })
		expect(res.status).toBe(400)
		expect(await res.text()).not.toMatch(KEY_IN_PAGE)
		expect((await chats(first)).status).toBe(200)
	})

	it('revokes on a confirmed request, refuses the key afterwards, and may be repeated', async () => {
		const cookie = await signIn()
		const key = await generate(cookie)
		const refused = await ui('/ui/key/revoke', { method: 'POST', form: {}, cookie })
		expect(refused.status).toBe(400)
		expect((await chats(key)).status).toBe(200)
		for (let again = 0; again < 2; again++) {
			const res = await ui('/ui/key/revoke', { method: 'POST', form: { confirm: 'on' }, cookie })
			expect(res.status).toBe(200)
			expect((await readPage(res)).title).toBe('Key revoked')
		}
		expect((await chats(key)).status).toBe(401)
		expect(await (await ui('/ui/accounts/default', { cookie })).text()).toContain('No key has been generated.')
	})

	it('offers the right forms: generate when there is no key, rotate and revoke with confirmations when there is', async () => {
		const cookie = await signIn()
		expect((await readPage(await ui('/ui/accounts/default', { cookie }))).forms).toEqual(expect.arrayContaining(['Generate a key -> /ui/key/rotate']))
		await generate(cookie)
		const page = await readPage(await ui('/ui/accounts/other', { cookie }))
		expect(page.forms).toEqual(expect.arrayContaining(['Rotate the key -> /ui/key/rotate', 'Revoke the key -> /ui/key/revoke']))
		expect(page.forms).not.toContain('Generate a key -> /ui/key/rotate')
		expect(page.text.match(/name="confirm" required/g)).toHaveLength(2) // the page of another account shows the deployment's key too
	})

	it('refuses a request that did not come from this site, and one with no session', async () => {
		const cookie = await signIn()
		for (const path of ['/ui/key/rotate', '/ui/key/revoke']) {
			for (const init of [{ origin: 'https://evil.test' }, { site: 'cross-site' }, { site: null, origin: null }]) {
				expect((await ui(path, { method: 'POST', form: { confirm: 'on' }, cookie, ...init })).status, path).toBe(403)
			}
			expect((await ui(path, { method: 'POST', form: { confirm: 'on' } })).status, path).toBe(401)
		}
		expect(await asDefault((instance) => instance.apiKeyGrant())).toBeNull()
	})

	it('answers a GET to the key paths with 404', async () => {
		expect((await ui('/ui/key/rotate', { cookie: await signIn() })).status).toBe(404)
	})

	it('works through Cloudflare Access too', async () => {
		const issuer = 'https://pages.cloudflareaccess.com'
		const aud = 'd'.repeat(64)
		const signer: Signer = await makeSigner('k1')
		stubCerts(issuer, () => jwks(signer))
		const headers = { 'Cf-Access-Jwt-Assertion': await sign({ alg: 'RS256', kid: 'k1' }, claims(issuer, aud, Date.now()), signer.privateKey) }
		const access = withEnv({ ACCESS_TEAM_DOMAIN: 'pages', ACCESS_AUD: aud })
		const res = await ui('/ui/key/rotate', { method: 'POST', form: {}, headers }, access)
		expect(res.status).toBe(200)
		const key = KEY_IN_PAGE.exec(await res.text())?.[0] as string
		expect((await chats(key)).status).toBe(200)
		expect((await ui('/ui/key/rotate', { method: 'POST', form: {} }, access)).status).toBe(403)
	})
})

describe('whether the key may send', () => {
	it('is off unless the box is ticked, and is stored and shown', async () => {
		const cookie = await signIn()
		const plain = await generate(cookie)
		expect(await bearerScopes(SPLIT_ENV, plain)).toEqual(['read', 'sync'])
		const stored = await asDefault((instance) => instance.apiKeyGrant())
		expect(stored).toEqual({ hash: await sha256Hex(plain), send: false })
		const sending = await generate(cookie, { send: 'on', confirm: 'on' })
		expect(await bearerScopes(SPLIT_ENV, sending)).toEqual(['read', 'sync', 'send'])
		expect(await (await ui('/ui/accounts/default', { cookie })).text()).toContain('It can read and sync and send.')
		expect(await (await ui('/ui/key/rotate', { method: 'POST', form: { send: 'on', confirm: 'on' }, cookie })).text()).toContain('This key can read, sync and send.')
	})

	it('can be turned off again by a rotation, which also ends the key that could send', async () => {
		const cookie = await signIn()
		const sending = await generate(cookie, { send: 'on' })
		const plain = await generate(cookie, { confirm: 'on' })
		expect(await bearerScopes(SPLIT_ENV, sending)).toEqual([])
		expect(await bearerScopes(SPLIT_ENV, plain)).toEqual(['read', 'sync'])
	})

	it('is never carried by the two secrets', async () => {
		await generate(await signIn(), { send: 'on' })
		for (const deploy of [SHARED, SPLIT_ENV]) {
			for (const token of [API, AGENT_TEST_TOKEN]) expect(await bearerScopes(deploy, token)).not.toContain('send')
		}
		expect(SEND_KEY_SCOPES).toEqual(['read', 'sync', 'send'])
		expect(AGENT_SCOPES).not.toContain('send')
	})

	it('names the warning and, while no command sends, says so; and says read only when one does', () => {
		const status = { state: { kind: 'unpaired' } as const, sync: undefined as never }
		const key = (sendCommandExists: boolean, send = false) => ({ apiKey: { createdAt: '2026-12-17T00:00:00.000Z', send }, sendCommandExists })
		const none = accountPage('default', status, { mode: 'read-only' }, { mode: 'split' }, 'password', key(false)).text
		expect(none).toContain('no command that sends yet')
		expect(none).toContain('can try to instruct it')
		expect(accountPage('default', status, { mode: 'read-only' }, { mode: 'split' }, 'password', key(true)).text).toContain('This deploy is read only')
		const open = accountPage('default', status, { mode: 'read-send' }, { mode: 'split' }, 'password', key(true, true)).text
		expect(open).not.toMatch(/no command that sends|This deploy is read only/)
		expect(open).toContain('It can read and sync and send.')
		expect(newKeyPage('wa_x', true, 'https://h.test', 'access').text).toContain('read, sync and send')
	})
})

describe('what a key-shaped bearer costs', () => {
	const counting = (grant: KeyGrant | null) => {
		const calls = { n: 0 }
		const stub = { getByName: () => ({ apiKeyGrant: async () => (calls.n++, grant), execute: async () => ({ ok: true, value: {} }) }) }
		return { calls, deploy: { ...SPLIT_ENV, ACCOUNT: stub as unknown as Env['ACCOUNT'] } as Env }
	}
	const shaped = newApiKey()

	it('makes no object call for a bearer that does not have the key\'s shape', async () => {
		const { calls, deploy } = counting(null)
		for (const token of ['nope', '', API, AGENT_TEST_TOKEN, `wa_${'a'.repeat(42)}`]) expect(await bearerScopes(deploy, token)).toEqual(token === AGENT_TEST_TOKEN ? AGENT_SCOPES : [])
		expect(calls.n).toBe(0)
	})

	it('makes one call for many requests, absence included, and asks again after the cache expires', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const { calls, deploy } = counting(null)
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
		const { calls, deploy } = counting(null)
		await Promise.all(Array.from({ length: 10 }, () => holdsASecret(deploy, shaped)))
		expect(calls.n).toBe(1)
	})

	it('does not cache a failure, and lets it reach the gateway as an unexpected error', async () => {
		let fail = true
		const stub = { getByName: () => ({ apiKeyGrant: async () => { if (fail) throw new Error('object lost'); return null } }) }
		const deploy = { ...SPLIT_ENV, ACCOUNT: stub as unknown as Env['ACCOUNT'] } as Env
		captureLogs()
		expect((await chats(shaped, deploy)).status).toBe(500)
		fail = false
		expect((await chats(shaped, deploy)).status).toBe(401)
	})

	it('holds what the key may do with its hash', async () => {
		const hash = await sha256Hex(shaped)
		for (const [send, scopes] of [[false, ['read', 'sync']], [true, ['read', 'sync', 'send']]] as const) {
			forgetStoredKey()
			expect(await generatedKeyScopes(counting({ hash, send }).deploy, shaped)).toEqual(scopes)
		}
		forgetStoredKey()
		expect(await generatedKeyScopes(counting({ hash, send: true }).deploy, newApiKey())).toEqual([]) // a key-shaped bearer that is not the key
	})

	it('drops the cache of the isolate that rotated, and a call in flight cannot put the old answer back', async () => {
		let release: (grant: KeyGrant | null) => void = () => {}
		let calls = 0
		const stub = { getByName: () => ({ apiKeyGrant: () => (calls++, new Promise<KeyGrant | null>((resolve) => (release = resolve))) }) }
		const deploy = { ...SPLIT_ENV, ACCOUNT: stub as unknown as Env['ACCOUNT'] } as Env
		const hash = await sha256Hex(shaped)
		const slow = generatedKeyScopes(deploy, shaped)
		forgetStoredKey() // a rotation lands while the old answer is on its way
		const old = release
		const fresh = generatedKeyScopes(deploy, shaped)
		expect(calls).toBe(2)
		old({ hash, send: true })
		expect(await slow).toEqual(['read', 'sync', 'send']) // that request had asked before the change
		release(null)
		expect(await fresh).toEqual([])
		expect(await generatedKeyScopes(deploy, shaped)).toEqual([])
		expect(calls).toBe(2)
	})
})

describe('a failed call that a rotation overtakes', () => {
	it('leaves the newer call in place', async () => {
		const rejections: ((error: Error) => void)[] = []
		let asked = 0
		const stub = { getByName: () => ({ apiKeyGrant: () => (asked++, new Promise<KeyGrant | null>((_resolve, reject) => rejections.push(reject))) }) }
		const deploy = { ...SPLIT_ENV, ACCOUNT: stub as unknown as Env['ACCOUNT'] } as Env
		const shaped = newApiKey()
		const stale = generatedKeyScopes(deploy, shaped)
		forgetStoredKey()
		const fresh = generatedKeyScopes(deploy, shaped)
		const joined = generatedKeyScopes(deploy, shaped)
		rejections[0]?.(new Error('lost'))
		await expect(stale).rejects.toThrow('lost')
		expect(asked).toBe(2) // the newer call was not forgotten, so the third request joined it
		rejections[1]?.(new Error('lost too'))
		await expect(fresh).rejects.toThrow('lost too')
		await expect(joined).rejects.toThrow('lost too')
	})
})

describe('every auth mode', () => {
	it('takes the key in shared and split, and refuses it, saying only why, in a misconfigured deploy', async () => {
		const key = await generate(await signIn())
		for (const deploy of [SHARED, SPLIT_ENV]) expect((await api('/v1/version', { token: key, env: deploy })).status).toBe(200)
		for (const deploy of [SAME, TOO_SHORT]) {
			expect(await bearerScopes(deploy, key)).toEqual([])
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
	it('are the pages\': an agent\'s scopes are refused, and the parameters are checked', async () => {
		for (const name of ['key.status', 'key.rotate', 'key.revoke'] as const) {
			expect(await asDefault((account) => account.execute(name, {}, AGENT_SCOPES))).toMatchObject({ ok: false, code: 'forbidden' })
		}
		expect(await asDefault((account) => account.execute('key.rotate', { send: 'yes' }, ALL_SCOPES))).toEqual({ ok: false, code: 'params', error: 'send must be a boolean' })
		expect(await asDefault((account) => account.execute('key.rotate', { other: 1 }, ALL_SCOPES))).toMatchObject({ ok: false, code: 'params' })
		expect(await asDefault((account) => account.execute('key.status', {}, ALL_SCOPES))).toEqual({ ok: true, value: { apiKey: null } })
	})

	it('are open in read-only mode, and report the time as ISO', async () => {
		const rotated = await asDefault((account) => account.execute('key.rotate', { send: true }, ALL_SCOPES))
		expect(rotated).toEqual({ ok: true, value: { key: expect.stringMatching(API_KEY_SHAPE), createdAt: expect.stringMatching(/Z$/), send: true } })
		expect(await asDefault((account) => account.execute('key.status', {}, ALL_SCOPES))).toEqual({ ok: true, value: { apiKey: { createdAt: expect.stringMatching(/Z$/), send: true } } })
	})

	it('write one row to rotate, one to revoke and none to revoke again, and a check reads one', async () => {
		const counts = await asDefault(async (account) => {
			const step = async (run: () => unknown) => {
				const before = account.sql.counts
				await run()
				const after = account.sql.counts
				return { written: after.written - before.written, read: after.read - before.read }
			}
			return {
				rotate: await step(() => account.execute('key.rotate', {}, ALL_SCOPES)),
				again: await step(() => account.execute('key.rotate', {}, ALL_SCOPES)),
				check: await step(() => account.apiKeyGrant()),
				revoke: await step(() => account.execute('key.revoke', {}, ALL_SCOPES)),
				revokeAgain: await step(() => account.execute('key.revoke', {}, ALL_SCOPES)),
				checkNone: await step(() => account.apiKeyGrant()),
			}
		})
		expect(counts.rotate.written).toBe(1)
		expect(counts.again.written).toBe(1)
		expect(counts.check).toEqual({ written: 0, read: 1 })
		expect(counts.revoke.written).toBe(1)
		expect(counts.revokeAgain.written).toBe(0)
		expect(counts.checkNone).toEqual({ written: 0, read: 1 }) // the engine counts the lookup that finds nothing
	})

	it('fail on the page as a failure page that links to a real account', async () => {
		const cookie = await signIn()
		const failing = (failOn: string): Env => withEnv({ ACCOUNT: { getByName: () => ({ execute: async (name: string) => (name === failOn ? { ok: false, code: 'internal', error: 'broke' } : { ok: true, value: { apiKey: null, key: 'k', send: false } }) }) } })
		for (const [failOn, path, form] of [['key.status', '/ui/key/rotate', {}], ['key.rotate', '/ui/key/rotate', {}], ['key.revoke', '/ui/key/revoke', { confirm: 'on' }], ['key.status', '/ui/accounts/default', undefined]] as const) {
			const res = await ui(path, { method: form ? 'POST' : 'GET', form, cookie }, failing(failOn))
			expect([failOn, res.status]).toEqual([failOn, 500])
			expect(await res.text()).toContain('href="/ui/accounts/default"')
		}
	})
})

describe('what the logs and the pages hold', () => {
	it('never has the key or its hash in a log line, through generating, using, rotating and revoking', async () => {
		const lines = captureLogs()
		const cookie = await signIn()
		const first = await generate(cookie)
		await chats(first)
		await chats(first, SHARED)
		const second = await generate(cookie, { send: 'on', confirm: 'on' })
		await chats(first)
		await ui('/ui/key/revoke', { method: 'POST', form: { confirm: 'on' }, cookie })
		await chats(second)
		const text = JSON.stringify(lines)
		expect(lines.length).toBeGreaterThan(0)
		for (const secret of [first, second, await sha256Hex(first), await sha256Hex(second)]) expect(text).not.toContain(secret)
		expect(lines.filter((line) => line.kind === 'command' && String(line.name).startsWith('key.')).map((line) => line.name)).toEqual(['key.status', 'key.rotate', 'key.status', 'key.rotate', 'key.status', 'key.revoke'])
	})
})
