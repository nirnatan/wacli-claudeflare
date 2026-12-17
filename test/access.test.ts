import { createLocalJWKSet } from 'jose'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { passedAccess, fetchCerts } from '../src/ui/access'
import type { FetchKeys } from '../src/ui/access'
import { b64url, certsUrl, claims, encodeToken, jwks, makeSigner, sign, stubCerts } from './access-helpers'
import type { Signer } from './access-helpers'
import { captureLogs } from './helpers'

vi.mock('jose', async (original) => {
	const jose = await original<typeof import('jose')>()
	return { ...jose, createLocalJWKSet: vi.fn(jose.createLocalJWKSet) }
})

const AUD = 'a'.repeat(64)
const NOW = Date.UTC(2026, 11, 17, 12)
const HOUR = 3_600_000
const DAY = 24 * HOUR

let good: Signer
let impostor: Signer // the same kid as `good`, another key
let rotated: Signer
beforeAll(async () => {
	;[good, impostor, rotated] = [await makeSigner('k1'), await makeSigner('k1'), await makeSigner('k2')]
})

afterEach(() => {
	vi.restoreAllMocks()
})

// The key cache lives for the isolate and is keyed by issuer, so each test names a team of its own.
let teams = 0
const team = () => {
	const issuer = `https://team${++teams}.cloudflareaccess.com`
	return { mode: 'access' as const, issuer, audience: AUD, emails: [] as string[] }
}
const request = (token?: string, extra: Record<string, string> = {}) =>
	new Request('https://example.test/ui', { headers: { ...(token === undefined ? {} : { 'Cf-Access-Jwt-Assertion': token }), ...extra } })
const serving = (...signers: Signer[]): FetchKeys => vi.fn(() => Promise.resolve(jwks(...signers)))
const header = { alg: 'RS256', kid: 'k1', typ: 'JWT' }

describe('passedAccess', () => {
	it('accepts a token signed by the team\'s key, for this issuer and audience', async () => {
		const setting = team()
		const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
		expect(await passedAccess(request(token), setting, NOW, serving(good))).toBe(true)
	})

	it('accepts an audience list that holds the application\'s tag among others', async () => {
		const setting = team()
		const token = await sign(header, claims(setting.issuer, AUD, NOW, { aud: ['b'.repeat(64), AUD] }), good.privateKey)
		expect(await passedAccess(request(token), setting, NOW, serving(good))).toBe(true)
	})

	describe('refuses', () => {
		type Build = (setting: ReturnType<typeof team>) => Promise<string | undefined>
		const forged = (over: Record<string, unknown>): Build => (setting) => sign(header, claims(setting.issuer, AUD, NOW, over), good.privateKey)
		const cases: [string, Build][] = [
			['a signature from another key under the same kid', (setting) => sign(header, claims(setting.issuer, AUD, NOW), impostor.privateKey)],
			['alg none', async (setting) => encodeToken({ alg: 'none', kid: 'k1' }, claims(setting.issuer, AUD, NOW), '')],
			[
				'HS256 signed with the public key as the secret',
				async (setting) => {
					const mac = await crypto.subtle.importKey('raw', good.spki, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
					const input = encodeToken({ alg: 'HS256', kid: 'k1' }, claims(setting.issuer, AUD, NOW), '').slice(0, -1)
					return `${input}.${b64url(await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode(input)))}`
				},
			],
			['another issuer', forged({ iss: 'https://other.cloudflareaccess.com' })],
			['another audience', forged({ aud: ['c'.repeat(64)] })],
			['an expired token', forged({ exp: Math.floor(NOW / 1000) - 1 })],
			['a token with no expiry', forged({ exp: undefined })],
			['a token not valid yet', forged({ nbf: Math.floor(NOW / 1000) + 60 })],
			['a token with no email', forged({ email: undefined })],
			['an empty email', forged({ email: '' })],
			['an email that is not text', forged({ email: 7 })],
			['a service token', forged({ email: undefined, common_name: 'abc.access', sub: '', type: 'service' })],
			['a token of another type, email and all', forged({ type: 'org' })],
			['a token with no type', forged({ type: undefined })],
			['a token whose kid no key holds', (setting) => sign({ ...header, kid: 'k9' }, claims(setting.issuer, AUD, NOW), good.privateKey)],
			['text that is not a token', async () => 'not-a-token'],
			['three parts of garbage', async () => 'a.b.c'],
			['an empty header value', async () => ''],
		]
		it.each(cases)('%s', async (_name, build) => {
			const setting = team()
			expect(await passedAccess(request(await build(setting)), setting, NOW, serving(good))).toBe(false)
		})

		it('a request with no header, and a valid token only in the cookie', async () => {
			const setting = team()
			const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
			const fetchKeys = serving(good)
			expect(await passedAccess(request(undefined), setting, NOW, fetchKeys)).toBe(false)
			expect(await passedAccess(request(undefined, { Cookie: `CF_Authorization=${token}` }), setting, NOW, fetchKeys)).toBe(false)
			expect(fetchKeys).not.toHaveBeenCalled() // nothing to verify, so the keys are not fetched for an anonymous caller
		})
	})

	describe('the team\'s keys', () => {
		it('are fetched once and reused for an hour, then fetched again', async () => {
			const setting = team()
			const fetchKeys = serving(good)
			const token = (at: number) => sign(header, claims(setting.issuer, AUD, at, { exp: Math.floor(at / 1000) + 3 * 3600 }), good.privateKey)
			await passedAccess(request(await token(NOW)), setting, NOW, fetchKeys)
			await passedAccess(request(await token(NOW)), setting, NOW + HOUR - 1, fetchKeys)
			expect(fetchKeys).toHaveBeenCalledTimes(1)
			expect(await passedAccess(request(await token(NOW)), setting, NOW + HOUR, fetchKeys)).toBe(true)
			expect(fetchKeys).toHaveBeenCalledTimes(2)
		})

		it('are fetched again for an unknown kid at most once a minute, and a rotated key then works', async () => {
			const setting = team()
			let published = jwks(good)
			const fetchKeys = vi.fn(() => Promise.resolve(published))
			const fresh = await sign({ ...header, kid: 'k2' }, claims(setting.issuer, AUD, NOW), rotated.privateKey)
			await passedAccess(request(await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)), setting, NOW, fetchKeys)
			expect(await passedAccess(request(fresh), setting, NOW + 1000, fetchKeys)).toBe(false) // not published yet
			expect(fetchKeys).toHaveBeenCalledTimes(1) // inside the minute since the first fetch
			published = jwks(good, rotated)
			expect(await passedAccess(request(fresh), setting, NOW + 59_999, fetchKeys)).toBe(false)
			expect(fetchKeys).toHaveBeenCalledTimes(1)
			expect(await passedAccess(request(fresh), setting, NOW + 60_000, fetchKeys)).toBe(true)
			expect(fetchKeys).toHaveBeenCalledTimes(2)
		})

		it('are tried again after ten seconds when the first fetch failed, and not before', async () => {
			const setting = team()
			const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
			const fetchKeys = vi.fn<FetchKeys>().mockResolvedValueOnce(null).mockResolvedValue(jwks(good))
			expect(await passedAccess(request(token), setting, NOW, fetchKeys)).toBe(false)
			expect(await passedAccess(request(token), setting, NOW + 9999, fetchKeys)).toBe(false)
			expect(fetchKeys).toHaveBeenCalledTimes(1)
			expect(await passedAccess(request(token), setting, NOW + 10_000, fetchKeys)).toBe(true)
			expect(fetchKeys).toHaveBeenCalledTimes(2)
		})

		it('stay in use when a refresh fails', async () => {
			const setting = team()
			const at = NOW + 2 * HOUR
			const token = await sign(header, claims(setting.issuer, AUD, at, { exp: Math.floor(at / 1000) + 600 }), good.privateKey)
			const fetchKeys = vi.fn<FetchKeys>().mockResolvedValueOnce(jwks(good)).mockResolvedValue(null)
			await passedAccess(request(token), setting, NOW, fetchKeys)
			expect(await passedAccess(request(token), setting, at, fetchKeys)).toBe(true)
			expect(fetchKeys).toHaveBeenCalledTimes(2)
		})

		it('are not trusted past seven days without a successful fetch, and are again once one lands', async () => {
			const setting = team()
			const at = (ms: number) => sign(header, claims(setting.issuer, AUD, NOW + ms, { exp: Math.floor((NOW + ms) / 1000) + 600 }), good.privateKey)
			const fetchKeys = vi.fn<FetchKeys>().mockResolvedValueOnce(jwks(good)).mockResolvedValueOnce(null).mockResolvedValue(jwks(good))
			await passedAccess(request(await at(0)), setting, NOW, fetchKeys)
			expect(await passedAccess(request(await at(7 * DAY - 1)), setting, NOW + 7 * DAY - 1, fetchKeys)).toBe(true) // a refresh failed, the held keys still work
			expect(await passedAccess(request(await at(7 * DAY)), setting, NOW + 7 * DAY, fetchKeys)).toBe(false)
			expect(await passedAccess(request(await at(7 * DAY + 10_000)), setting, NOW + 7 * DAY + 10_000, fetchKeys)).toBe(true)
		})

		it('are compiled once per fetch, not once per request', async () => {
			const setting = team()
			const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
			vi.mocked(createLocalJWKSet).mockClear()
			for (let i = 0; i < 3; i++) await passedAccess(request(token), setting, NOW + i, serving(good))
			expect(createLocalJWKSet).toHaveBeenCalledTimes(1)
		})

		it('do not carry over between teams', async () => {
			const [one, two] = [team(), team()]
			const token = await sign(header, claims(two.issuer, AUD, NOW), good.privateKey)
			expect(await passedAccess(request(token), two, NOW, serving(good))).toBe(true)
			expect(await passedAccess(request(token), one, NOW, serving(rotated))).toBe(false)
		})

		it.each([
			['entries that are not keys', { keys: [{ kty: 'RSA', kid: 'k1' }, 'junk' as never] }],
			['an empty list', { keys: [] }],
		])('that are %s refuse the token, write one error line and do not throw', async (_name, answer) => {
			const setting = team()
			const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
			const lines = captureLogs()
			expect(await passedAccess(request(token), setting, NOW, () => Promise.resolve(answer))).toBe(false)
			expect(lines).toEqual([{ kind: 'unexpected', surface: 'page', outcome: 'error', error: { code: 'internal', message: 'the Cloudflare Access signing keys could not be fetched (no usable keys in the answer)' } }])
			expect(await passedAccess(request(token), setting, NOW + 1, () => Promise.resolve(answer))).toBe(false)
			expect(lines).toHaveLength(1) // the throttle holds
		})

		it('are fetched once for requests that arrive during a fetch, and a failure writes one line', async () => {
			const setting = team()
			const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
			let fail: (reason: Error) => void = () => undefined
			const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((_resolve, reject) => { fail = reject }))
			const lines = captureLogs()
			const burst = Promise.all(Array.from({ length: 5 }, (_, i) => passedAccess(request(token), setting, NOW + i, fetchCerts)))
			await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
			fail(new TypeError('offline'))
			expect(await burst).toEqual([false, false, false, false, false])
			expect(spy).toHaveBeenCalledTimes(1)
			expect(lines).toHaveLength(1)
		})

		it('are shared with a request that arrives while the first fetch is in flight', async () => {
			const setting = team()
			const token = await sign(header, claims(setting.issuer, AUD, NOW), good.privateKey)
			let publish: (keys: ReturnType<typeof jwks>) => void = () => undefined
			const fetchKeys = vi.fn<FetchKeys>(() => new Promise((resolve) => { publish = resolve }))
			const burst = Promise.all([passedAccess(request(token), setting, NOW, fetchKeys), passedAccess(request(token), setting, NOW + 1, fetchKeys)])
			await vi.waitFor(() => expect(fetchKeys).toHaveBeenCalledTimes(1))
			publish(jwks(good))
			expect(await burst).toEqual([true, true])
			expect(fetchKeys).toHaveBeenCalledTimes(1)
		})
	})
})

describe('the email allowlist', () => {
	const signFor = async (setting: ReturnType<typeof team>, email: string) => sign(header, claims(setting.issuer, AUD, NOW, { email }), good.privateKey)
	const listing = (...emails: string[]) => ({ ...team(), emails })

	it('accepts only a listed email, whatever its case', async () => {
		const setting = listing('owner@example.test', 'second@example.test')
		expect(await passedAccess(request(await signFor(setting, 'Owner@Example.TEST')), setting, NOW, serving(good))).toBe(true)
		expect(await passedAccess(request(await signFor(setting, 'stranger@example.test')), setting, NOW, serving(good))).toBe(false)
	})

	it('accepts every email when the list is empty', async () => {
		const setting = listing()
		expect(await passedAccess(request(await signFor(setting, 'stranger@example.test')), setting, NOW, serving(good))).toBe(true)
	})
})

describe('a failed keys fetch', () => {
	const issuer = 'https://logging.cloudflareaccess.com'
	const line = (why: string) => ({ kind: 'unexpected', surface: 'page', outcome: 'error', error: { code: 'internal', message: `the Cloudflare Access signing keys could not be fetched (${why})` } })

	it.each([
		['an error status', () => Promise.resolve(new Response('secret body', { status: 503 })), 'status 503'],
		['a body that is not JSON', () => Promise.resolve(new Response('<html>')), 'SyntaxError'],
		['a body with no key list', () => Promise.resolve(Response.json({ keys: 'x' })), 'no key list in the answer'],
		['a network failure', () => Promise.reject(new TypeError('offline')), 'TypeError'],
		['a body stream that fails with text, not an error', () => Promise.resolve(new Response(new ReadableStream({ start: (stream) => stream.error('offline') }))), 'unknown error'],
	])('writes one error line for %s, with no URL, team or answer text', async (_name, answer, why) => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(answer)
		const lines = captureLogs()
		expect(await fetchCerts(issuer)).toBeNull()
		expect(lines).toEqual([line(why)])
		expect(lines.methods).toEqual(['error'])
		expect(JSON.stringify(lines)).not.toMatch(/logging|cloudflareaccess|secret body/)
	})

	it('writes nothing for a good fetch', async () => {
		stubCerts(issuer, () => jwks(good))
		const lines = captureLogs()
		await fetchCerts(issuer)
		expect(lines).toEqual([])
	})
})

describe('fetchCerts', () => {
	const issuer = 'https://fetching.cloudflareaccess.com'

	it('reads the keys of the team\'s certs URL', async () => {
		const spy = stubCerts(issuer, () => jwks(good))
		expect(await fetchCerts(issuer)).toEqual(jwks(good))
		expect(spy.mock.calls.map(([input]) => input)).toEqual([certsUrl(issuer)])
	})

	it.each([
		['an error status', () => Promise.resolve(new Response('no', { status: 500 }))],
		['a body that is not JSON', () => Promise.resolve(new Response('<html>'))],
		['a null body', () => Promise.resolve(Response.json(null))],
		['a body with no key list', () => Promise.resolve(Response.json({ keys: 'x' }))],
		['a network failure', () => Promise.reject(new TypeError('offline'))],
	])('gives null for %s', async (_name, answer) => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(answer)
		expect(await fetchCerts(issuer)).toBeNull()
	})
})
