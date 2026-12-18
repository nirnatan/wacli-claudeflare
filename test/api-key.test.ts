import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_KEY_SHAPE, generatedKeyScopes, newApiKey, sha256Hex } from '../src/api-key'
import { AUTH_CACHE_MS as KEY_CACHE_MS, AuthLookupFailed as KeyLookupFailed, FAILED_LOOKUP_MS, forgetDeploymentAuth as forgetStoredKey } from '../src/deployment-auth'
import type { StoredKey } from '../src/api-key'
import { bearerScopes, holdsASecret } from '../src/auth'
import { runCommand } from '../src/commands/run'
import { ALL_SCOPES, AGENT_SCOPES, SEND_KEY_SCOPES } from '../src/scopes'
import type { Scope } from '../src/scopes'
import { claims, jwks, makeSigner, sign, stubCerts } from './access-helpers'
import type { Signer } from './access-helpers'
import { AGENT_TEST_TOKEN, API, api, captureLogs, SAME, SHARED, SPLIT_ENV, TOO_SHORT, withEnv } from './helpers'
import type { LoggedLine } from './helpers'
import { plain as pagePlain, readPage, signIn, ui } from './ui-helpers'
import { accountPage, newKeyPage, sendAvailability } from '../src/ui/views'

const KEY_IN_PAGE = /wa_[A-Za-z0-9_-]{43}/

const asKeyHolder = (name: 'key.rotate' | 'key.revoke', params: unknown = {}, scopes: readonly Scope[] = ALL_SCOPES) => runCommand(env, 'default', name, params, scopes)
const storedRows = () => runInDurableObject(env.ACCOUNT.getByName('default'), (_instance, state) => state.storage.sql.exec('SELECT * FROM api_key').toArray())

beforeEach(async () => {
	forgetStoredKey()
	await asKeyHolder('key.revoke')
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
		const account = pagePlain(await (await ui('/ui/accounts/default', { cookie })).text())
		expect(account).not.toContain(key)
		expect(account).toMatch(/A key was generated \d{4}-\d{2}-\d{2} \d\d:\d\d UTC\. It can read and sync, and cannot send\./)
		const stored = await storedRows()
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

	it('does not rotate, and does not show a key, without the confirmation: a stale or repeated Generate says so', async () => {
		const cookie = await signIn()
		const first = await generate(cookie)
		const res = await ui('/ui/key/rotate', { method: 'POST', form: { send: 'on' }, cookie })
		expect(res.status).toBe(409)
		const text = await res.text()
		expect(text).not.toMatch(KEY_IN_PAGE)
		expect(text).toContain('A key already exists. Tick the box to replace it.')
		expect(text).toContain('href="/ui/accounts/default"')
		expect((await chats(first)).status).toBe(200)
		expect(await bearerScopes(SPLIT_ENV, first)).toEqual(['read', 'sync']) // and the refused request did not give it send
	})

	it('revokes on a confirmed request, refuses the key afterwards, and may be repeated', async () => {
		const cookie = await signIn()
		const key = await generate(cookie)
		const refused = await ui('/ui/key/revoke', { method: 'POST', form: {}, cookie })
		expect(refused.status).toBe(400)
		expect(await refused.text()).toContain('Tick the box to confirm')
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
		const page = await readPage(await ui('/ui/accounts/default', { cookie }))
		expect(page.forms).toEqual(expect.arrayContaining(['Rotate the key -> /ui/key/rotate', 'Revoke the key -> /ui/key/revoke']))
		expect(page.forms).not.toContain('Generate a key -> /ui/key/rotate')
		expect(page.text.match(/name="confirm" required/g)).toHaveLength(2)
		expect(page.text).toContain('stops working within 30 seconds.')
	})

	it('shows no key form on another account\'s page, only a link to the default account\'s', async () => {
		const cookie = await signIn()
		await generate(cookie)
		const page = await readPage(await ui('/ui/accounts/other', { cookie }))
		expect(page.forms.filter((form) => form.includes('/ui/key/'))).toEqual([])
		expect(page.text).toContain('belongs to the deployment')
		expect(page.text).toContain('href="/ui/accounts/default"')
	})

	it('says the old key stops working within 30 seconds, and, in a misconfigured deploy, that the new one will not work yet', async () => {
		const cookie = await signIn()
		const text = await (await ui('/ui/key/rotate', { method: 'POST', form: {}, cookie })).text()
		expect(text).toContain('Any earlier key stops working within 30 seconds.')
		expect(text).not.toContain('will not work until')
		const broken = await (await ui('/ui/key/rotate', { method: 'POST', form: { confirm: 'on' }, cookie }, TOO_SHORT)).text()
		expect(broken).toContain('AGENT_TOKEN is shorter than 32 characters, so the API accepts no bearer token until it is replaced. This key will not work until that is fixed.')
		expect(newKeyPage('wa_x', false, 'https://h.test', { mode: 'misconfigured', problem: 'too-short' }, 'password').text).toContain('AGENT_TOKEN is shorter than 32 characters')
	})

	it('refuses a request that did not come from this site, and one with no session', async () => {
		const cookie = await signIn()
		for (const path of ['/ui/key/rotate', '/ui/key/revoke']) {
			for (const init of [{ origin: 'https://evil.test' }, { site: 'cross-site' }, { site: null, origin: null }]) {
				expect((await ui(path, { method: 'POST', form: { confirm: 'on' }, cookie, ...init })).status, path).toBe(403)
			}
			expect((await ui(path, { method: 'POST', form: { confirm: 'on' } })).status, path).toBe(401)
		}
		expect((await env.ACCOUNT.getByName('default').deploymentAuth()).key).toBeNull()
	})

	it('answers a GET to the key paths with 404', async () => {
		expect((await ui('/ui/key/rotate', { cookie: await signIn() })).status).toBe(404)
	})

	it('works through Cloudflare Access too', async () => {
		const issuer = 'https://apikey.cloudflareaccess.com'
		const aud = 'd'.repeat(64)
		const signer: Signer = await makeSigner('k1')
		stubCerts(issuer, () => jwks(signer))
		const headers = { 'Cf-Access-Jwt-Assertion': await sign({ alg: 'RS256', kid: 'k1' }, claims(issuer, aud, Date.now()), signer.privateKey) }
		const access = withEnv({ ACCESS_TEAM_DOMAIN: 'apikey', ACCESS_AUD: aud })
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
		const stored = (await env.ACCOUNT.getByName('default').deploymentAuth()).key
		expect(stored).toEqual({ hash: await sha256Hex(plain), createdAt: expect.any(Number), send: false })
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
		const status = (send: boolean) => ({ state: { kind: 'unpaired' } as const, sync: undefined as never, apiKey: { createdAt: '2026-12-17T00:00:00.000Z', send }, pageAuth: { password: null, access: null } })
		const VIEW = { setBy: null, host: 'h.test' } as const
		const none = accountPage('default', status(false), { mode: 'read-only' }, { mode: 'split' }, 'password', VIEW).text // no send command exists yet
		expect(none).toContain('no command that sends yet')
		expect(none).toContain('can try to instruct it')
		expect(sendAvailability(true, { mode: 'read-only' })).toMatchObject({ text: expect.stringContaining('This deploy is read only') })
		expect(sendAvailability(true, { mode: 'read-send' })).toBe(false)
		const open = accountPage('default', status(true), { mode: 'read-send' }, { mode: 'split' }, 'password', VIEW).text
		expect(open).toContain('It can read and sync and send.')
		expect(newKeyPage('wa_x', true, 'https://h.test', { mode: 'split' }, 'access').text).toContain('read, sync and send')
		expect(newKeyPage('wa_x', true, 'https://h.test', { mode: 'split' }, 'access').text).toContain('<p class="key" id="api-key">wa_x</p>\n<p><button type="button" class="primary" data-copy="api-key" hidden>Copy key</button></p>')
	})
})

/** A deploy whose default account answers the gateway's question with `key`, and any command with success. */
const keyStub = (key: () => Promise<StoredKey | null>): Env =>
	withEnv({ AGENT_TOKEN: AGENT_TEST_TOKEN, ACCOUNT: { getByName: () => ({ deploymentAuth: async () => ({ key: await key(), pages: { secret: null, access: null } }), execute: async () => ({ ok: true, value: {} }) }) } })

describe('what a key-shaped bearer costs', () => {
	const counting = (grant: StoredKey | null) => {
		const calls = { n: 0 }
		return { calls, deploy: keyStub(async () => (calls.n++, grant)) }
	}
	const shaped = newApiKey()
	const stored = async (send: boolean): Promise<StoredKey> => ({ hash: await sha256Hex(shaped), createdAt: 0, send })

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

	it('holds what the key may do with its hash', async () => {
		for (const [send, scopes] of [[false, ['read', 'sync']], [true, ['read', 'sync', 'send']]] as const) {
			forgetStoredKey()
			expect(await generatedKeyScopes(counting(await stored(send)).deploy, shaped)).toEqual(scopes)
		}
		forgetStoredKey()
		expect(await generatedKeyScopes(counting(await stored(true)).deploy, newApiKey())).toEqual([]) // a key-shaped bearer that is not the key
	})

	it('drops the cache of the isolate that rotated, and a call in flight cannot put the old answer back', async () => {
		const resolvers: ((grant: StoredKey | null) => void)[] = []
		const deploy = keyStub(() => new Promise<StoredKey | null>((resolve) => resolvers.push(resolve)))
		const slow = generatedKeyScopes(deploy, shaped)
		forgetStoredKey() // a rotation lands while the old answer is on its way
		const fresh = generatedKeyScopes(deploy, shaped)
		expect(resolvers).toHaveLength(2)
		resolvers[1]?.(null) // the new answer first, the old one after it
		expect(await fresh).toEqual([])
		resolvers[0]?.(await stored(true))
		expect(await slow).toEqual(['read', 'sync', 'send']) // that request had asked before the change
		expect(await generatedKeyScopes(deploy, shaped)).toEqual([])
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
			return null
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
		const deploy = keyStub(() => new Promise<StoredKey | null>((_resolve, reject) => rejections.push(reject)))
		const stale = generatedKeyScopes(deploy, shaped())
		forgetStoredKey()
		const fresh = generatedKeyScopes(deploy, shaped())
		rejections[0]?.(new Error('lost'))
		await expect(stale).rejects.toThrow(KeyLookupFailed)
		vi.advanceTimersByTime(FAILED_LOOKUP_MS + 1) // the old failure's window is over, the newer call's has not begun
		const joined = generatedKeyScopes(deploy, shaped())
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
		for (const name of ['key.rotate', 'key.revoke'] as const) expect(await asKeyHolder(name, {}, AGENT_SCOPES)).toMatchObject({ ok: false, code: 'forbidden' })
		expect(await asKeyHolder('key.rotate', { send: 'yes' })).toEqual({ ok: false, code: 'params', error: 'send must be a boolean' })
		expect(await asKeyHolder('key.rotate', { replace: 1 })).toEqual({ ok: false, code: 'params', error: 'replace must be a boolean' })
		expect(await asKeyHolder('key.rotate', { other: 1 })).toMatchObject({ ok: false, code: 'params' })
	})

	it('make a key, refuse a second without replace, and replace it with replace', async () => {
		const first = await asKeyHolder('key.rotate', { send: true })
		expect(first).toEqual({ ok: true, value: { key: expect.stringMatching(API_KEY_SHAPE), createdAt: expect.stringMatching(/Z$/), send: true } })
		const refused = await asKeyHolder('key.rotate', {})
		expect(refused).toEqual({ ok: false, code: 'conflict', error: expect.any(String) })
		expect(JSON.stringify(refused)).not.toMatch(API_KEY_SHAPE)
		expect((await env.ACCOUNT.getByName('default').deploymentAuth()).key).toMatchObject({ send: true }) // the refusal changed nothing
		const second = await asKeyHolder('key.rotate', { replace: true })
		expect(second).toMatchObject({ ok: true, value: { send: false } })
		expect((await env.ACCOUNT.getByName('default').deploymentAuth()).key?.hash).toBe(await sha256Hex((second as { value: { key: string } }).value.key))
	})

	it('let one of two rotations that arrive together win, whichever finishes its hash first', async () => {
		const results = await Promise.all([asKeyHolder('key.rotate'), asKeyHolder('key.rotate'), asKeyHolder('key.rotate')])
		expect(results.map((result) => (result.ok ? 'ok' : result.code)).sort()).toEqual(['conflict', 'conflict', 'ok'])
		const winner = results.find((result) => result.ok) as { value: { key: string } }
		expect((await env.ACCOUNT.getByName('default').deploymentAuth()).key?.hash).toBe(await sha256Hex(winner.value.key))
	})

	it('write one row to rotate, none to a refused rotation, one to revoke and none to revoke again, and a check reads two', async () => {
		const counts = await runInDurableObject(env.ACCOUNT.getByName('default'), async (account) => {
			const step = async (run: () => unknown) => {
				const before = account.sql.counts
				await run()
				const after = account.sql.counts
				return { written: after.written - before.written, read: after.read - before.read }
			}
			return {
				rotate: await step(() => account.execute('key.rotate', {}, ALL_SCOPES)),
				refused: await step(() => account.execute('key.rotate', {}, ALL_SCOPES)),
				replaced: await step(() => account.execute('key.rotate', { replace: true }, ALL_SCOPES)),
				check: await step(() => account.deploymentAuth()),
				revoke: await step(() => account.execute('key.revoke', {}, ALL_SCOPES)),
				revokeAgain: await step(() => account.execute('key.revoke', {}, ALL_SCOPES)),
				checkNone: await step(() => account.deploymentAuth()),
			}
		})
		expect(counts.rotate.written).toBe(1)
		expect(counts.refused.written).toBe(0)
		expect(counts.replaced.written).toBe(1)
		expect(counts.check).toEqual({ written: 0, read: 2 }) // the key's row and the pages' sign-in row
		expect(counts.revoke.written).toBe(1)
		expect(counts.revokeAgain.written).toBe(0)
		expect(counts.checkNone).toEqual({ written: 0, read: 2 }) // the engine counts the lookup that finds nothing
	})

	it('are reported by auth.status of the default account, and a key written in another account\'s table is not the deployment\'s', async () => {
		expect(await runCommand(env, 'default', 'auth.status', {}, ALL_SCOPES)).toMatchObject({ ok: true, value: { apiKey: null } })
		await asKeyHolder('key.rotate', { send: true })
		expect(await runCommand(env, 'default', 'auth.status', {}, ALL_SCOPES)).toMatchObject({ ok: true, value: { apiKey: { createdAt: expect.stringMatching(/Z$/), send: true } } })
		const status = await runCommand(env, 'key-elsewhere', 'auth.status', {}, ALL_SCOPES)
		expect(status).toMatchObject({ ok: true, value: { apiKey: null } })
		expect(JSON.stringify(await runCommand(env, 'default', 'auth.status', {}, ALL_SCOPES))).not.toContain('hash')
		expect(await runCommand(env, 'default', 'auth.status', {}, AGENT_SCOPES)).toMatchObject({ ok: false, code: 'forbidden' })
	})

	it('fail on the page as a failure page that links to the default account, and a conflict says what to tick', async () => {
		const cookie = await signIn()
		const failing = (code: string, error: string): Env => withEnv({ ACCOUNT: { getByName: () => ({ execute: async () => ({ ok: false, code, error }) }) } })
		for (const [path, form] of [['/ui/key/rotate', {}], ['/ui/key/revoke', { confirm: 'on' }]] as const) {
			const res = await ui(path, { method: 'POST', form, cookie }, failing('internal', 'broke'))
			expect([path, res.status]).toEqual([path, 500])
			expect(await res.text()).toContain('href="/ui/accounts/default"')
		}
		const conflict = await ui('/ui/key/rotate', { method: 'POST', form: {}, cookie }, failing('conflict', 'a key already exists: pass replace to replace it'))
		expect(conflict.status).toBe(409)
		expect(await conflict.text()).toContain('A key already exists. Tick the box to replace it.')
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
		expect(lines.filter((line) => line.kind === 'command' && String(line.name).startsWith('key.')).map((line) => line.name)).toEqual(['key.rotate', 'key.rotate', 'key.revoke'])
	})
})
