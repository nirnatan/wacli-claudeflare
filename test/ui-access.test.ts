import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { UI_ROUTES } from '../src/ui/handler'
import { claims, jwks, makeSigner, sign, stubCerts } from './access-helpers'
import type { Signer } from './access-helpers'
import { api, captureLogs, withEnv } from './helpers'
import { plain, readPage, signIn, ui } from './ui-helpers'

const ISSUER = 'https://pages.cloudflareaccess.com' // the key cache lives for the module and is keyed by issuer, so each file names a team of its own
const AUD = 'd'.repeat(64)
const ACCESS = withEnv({ ACCESS_TEAM_DOMAIN: 'pages', ACCESS_AUD: AUD })
const LOGOUT = '/cdn-cgi/access/logout'

let signer: Signer
beforeAll(async () => {
	signer = await makeSigner('k1')
})

afterEach(() => {
	vi.restoreAllMocks()
})

const token = (over: Record<string, unknown> = {}) => sign({ alg: 'RS256', kid: 'k1' }, claims(ISSUER, AUD, Date.now(), over), signer.privateKey)
const asOwner = async () => ({ 'Cf-Access-Jwt-Assertion': await token() })
const certs = () => stubCerts(ISSUER, () => jwks(signer))

describe('pages in access mode', () => {
	it('answers a visitor with no token a 403 notice and no sign-in form', async () => {
		certs()
		const res = await ui('/ui', {}, ACCESS)
		expect(res.status).toBe(403)
		const page = await readPage(res)
		expect(page.title).toBe('Sign in through Cloudflare Access')
		expect(page.text).not.toMatch(/<form|type="password"|Sign out/)
	})

	it('redirects a visitor holding a valid token from /ui to the default account', async () => {
		certs()
		const res = await ui('/ui', { headers: await asOwner() }, ACCESS)
		expect([res.status, res.headers.get('Location'), res.headers.get('Set-Cookie')]).toEqual([303, '/ui/accounts/default', null])
	})

	it('shows the account page with a link out through Access and no password sign-out form', async () => {
		certs()
		const res = await ui('/ui/accounts/default', { headers: await asOwner() }, ACCESS)
		expect(res.status).toBe(200)
		const page = await readPage(res)
		expect(page.text).toContain(`href="${LOGOUT}"`)
		expect(page.text).not.toContain('logout-session')
		expect(page.text).not.toContain('owner@example.test') // the person's email is not shown
	})

	it('closes the password sign-in and never issues the session cookie', async () => {
		certs()
		const headers = await asOwner()
		for (const extra of [{}, headers]) {
			for (const [path, form] of [['/ui/login', { token: 'test-token' }], ['/ui/logout-session', {}]] as const) {
				const res = await ui(path, { method: 'POST', form, headers: extra }, ACCESS)
				expect([path, res.status, res.headers.get('Set-Cookie')]).toEqual([path, 404, null])
			}
		}
	})

	it('answers every route that needs an owner with 403 when there is no valid token', async () => {
		certs()
		for (const row of UI_ROUTES.filter((each) => each.access === 'session' && each.only !== 'password')) {
			const path = row.pattern.source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/').replace(/\(\[\^\/\]\+\)/g, 'default')
			const res = await ui(path, { method: row.method, form: row.method === 'POST' ? {} : undefined }, ACCESS)
			expect([row.method, path, res.status]).toEqual([row.method, path, 403])
		}
	})

	it('lets a valid token do what the password session did, on every route', async () => {
		certs()
		const headers = await asOwner()
		const cases: [string, string, Record<string, string> | undefined, number][] = [
			['GET', '/ui/accounts?account=other', undefined, 303],
			['GET', '/ui/accounts?account=bad%20name', undefined, 400],
			['POST', '/ui/accounts/default/cancel', {}, 303],
			['POST', '/ui/accounts/default/connect', {}, 200],
			['POST', '/ui/accounts/default/logout', {}, 200],
			['GET', '/ui/accounts/bad%20name', undefined, 400],
		]
		for (const [method, path, form, status] of cases) {
			const res = await ui(path, { method, form, headers }, ACCESS)
			expect([method, path, res.status]).toEqual([method, path, status])
		}
		const failed = await ui('/ui/accounts/default/start', { method: 'POST', form: { method: 'code', phone: 'letters' }, headers }, ACCESS)
		expect(failed.status).toBe(400)
		expect(await failed.text()).toContain(`href="${LOGOUT}"`) // a failure page offers the same way out
	})

	it('does not take a cookie for a token: not the Access cookie, and not the password session', async () => {
		certs()
		const valid = (await asOwner())['Cf-Access-Jwt-Assertion']
		const password = await signIn()
		for (const cookie of [`CF_Authorization=${valid}`, password]) {
			const res = await ui('/ui/accounts/default', { cookie }, ACCESS)
			expect([res.status, cookie.split('=')[0]]).toEqual([403, cookie.split('=')[0]])
		}
	})

	it('refuses a token that fails verification, and says nothing of why', async () => {
		certs()
		const wrong = await token({ aud: ['e'.repeat(64)] })
		const res = await ui('/ui/accounts/default', { headers: { 'Cf-Access-Jwt-Assertion': wrong } }, ACCESS)
		expect(res.status).toBe(403)
		expect(await res.text()).not.toContain('audience')
	})

	it('refuses everyone, with one error line, when the certs cannot be fetched and no key is held', async () => {
		const other = withEnv({ ACCESS_TEAM_DOMAIN: 'unreachable', ACCESS_AUD: AUD })
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
		const lines = captureLogs()
		const res = await ui('/ui/accounts/default', { headers: await asOwner() }, other)
		expect(res.status).toBe(403)
		expect(lines).toEqual([{ kind: 'unexpected', surface: 'page', outcome: 'error', error: { code: 'internal', message: 'the Cloudflare Access signing keys could not be fetched (TypeError)' } }])
	})

	it('keeps the same-origin check on a POST', async () => {
		certs()
		const headers = await asOwner()
		for (const init of [{ origin: 'https://evil.test' }, { site: 'cross-site' }, { site: null, origin: null }]) {
			const res = await ui('/ui/accounts/default/cancel', { method: 'POST', form: {}, headers, ...init }, ACCESS)
			expect([init, res.status]).toEqual([init, 403])
		}
	})

	it('does not close the pages for an AGENT_TOKEN equal to the API token: the password is not what signs in', async () => {
		certs()
		const res = await ui('/ui/accounts/default', { headers: await asOwner() }, withEnv({ ACCESS_TEAM_DOMAIN: 'pages', ACCESS_AUD: AUD, AGENT_TOKEN: 'test-token' }))
		expect(res.status).toBe(200)
	})
})

describe('pages with an email allowlist', () => {
	const env = (list: string) => withEnv({ ACCESS_TEAM_DOMAIN: 'pages', ACCESS_AUD: AUD, ACCESS_EMAILS: list })

	it('sign in a listed email and give anyone else the same 403 page as no token', async () => {
		certs()
		const listed = await ui('/ui/accounts/default', { headers: await asOwner() }, env('Owner@example.test'))
		expect(listed.status).toBe(200)
		const stranger = await ui('/ui/accounts/default', { headers: await asOwner() }, env('someone@example.test'))
		const anonymous = await ui('/ui/accounts/default', {}, env('someone@example.test'))
		expect([stranger.status, await stranger.text()]).toEqual([403, await anonymous.text()])
	})
})

describe('pages with a half-set or malformed Access setting', () => {
	const BROKEN: [string, Record<string, string>][] = [
		['only the team domain', { ACCESS_TEAM_DOMAIN: 'pages' }],
		['only the audience', { ACCESS_AUD: AUD }],
		['a team domain that is not one', { ACCESS_TEAM_DOMAIN: 'pages.example.com', ACCESS_AUD: AUD }],
		['an audience that is not a tag', { ACCESS_TEAM_DOMAIN: 'pages', ACCESS_AUD: 'short' }],
		['an email list with no address', { ACCESS_TEAM_DOMAIN: 'pages', ACCESS_AUD: AUD, ACCESS_EMAILS: 'nobody' }],
		['an email list and no Access setting', { ACCESS_EMAILS: 'owner@example.test' }],
	]

	it.each(BROKEN)('closes every page, token and password included, with %s', async (_what, extra) => {
		certs()
		const broken = withEnv(extra)
		const headers = await asOwner()
		const cookie = await signIn()
		for (const init of [{}, { headers }, { cookie }]) {
			for (const [method, path] of [['GET', '/ui'], ['GET', '/ui/accounts/default'], ['POST', '/ui/login'], ['POST', '/ui/accounts/default/cancel']] as const) {
				const res = await ui(path, { method, form: method === 'POST' ? { token: 'test-token' } : undefined, ...init }, broken)
				expect([method, path, res.status]).toEqual([method, path, 500])
				const text = plain(await res.text())
				expect(text).toContain('misconfigured')
				expect(text).not.toMatch(/pages\.example|short|ACCESS_/)
			}
		}
	})

	it('says why on GET /v1/version to a holder of a secret, and shows neither setting', async () => {
		for (const [, extra] of BROKEN) {
			const body = await (await api('/v1/version', { env: withEnv(extra) })).json<{ pages: unknown }>()
			expect(body.pages).toMatchObject({ mode: 'misconfigured' })
			expect(JSON.stringify(body)).not.toMatch(/cloudflareaccess|short|ddddd|example\.com/)
		}
		expect((await (await api('/v1/version', { env: ACCESS })).json<{ pages: unknown }>()).pages).toEqual({ mode: 'access' })
		expect(JSON.stringify(await (await api('/v1/version', { env: ACCESS })).json())).not.toContain(AUD)
	})
})
