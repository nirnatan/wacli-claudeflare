import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account } from '../src/account'
import { PAGES_PROBLEM_TEXT } from '../src/auth'
import type { PagesProblem } from '../src/auth'
import { runCommand } from '../src/commands/run'
import { forgetDeploymentAuth } from '../src/deployment-auth'
import { checkPassword, MAX_PASSWORD_LENGTH, pageAuthState, pageAuthStatus, PASSWORD_ITERATIONS, saveAccess, savePassword } from '../src/page-auth'
import { Throttle } from '../src/throttle'
import { accountPage } from '../src/ui/views'
import { PAGES_CALLER } from '../src/scopes'
import { claims, jwks, makeSigner, sign, stubCerts } from './access-helpers'
import type { Signer } from './access-helpers'
import { api, captureLogs, SHARED, withEnv } from './helpers'
import { cookiePair, plain, readPage, signIn, ui } from './ui-helpers'

const ISSUER = 'https://signin.cloudflareaccess.com'
const AUD = 'd'.repeat(64)
const OTHER_AUD = 'e'.repeat(64)
const NEW = 'a-long-new-password'
const DEPLOY = withEnv({}) // a copy, so the gateway runs in this isolate with the certs stub in force

const defaultObject = () => env.ACCOUNT.getByName('default')
const inDefault = <T>(body: (account: Account, sql: DurableObjectStorage['sql']) => T | Promise<T>) =>
	runInDurableObject(defaultObject(), (instance: Account, state) => body(instance, state.storage.sql))
const stored = () => inDefault((_account, sql) => sql.exec('SELECT * FROM page_auth').toArray())

beforeEach(async () => {
	forgetDeploymentAuth()
	await inDefault((account, sql) => {
		sql.exec('DELETE FROM page_auth')
		account.throttle.succeed()
	})
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

let signer: Signer
beforeAll(async () => {
	signer = await makeSigner('k1')
})
const token = (aud = AUD, over: Record<string, unknown> = {}) => sign({ alg: 'RS256', kid: 'k1' }, claims(ISSUER, aud, Date.now(), over), signer.privateKey)
const certs = () => stubCerts(ISSUER, () => jwks(signer))

const changePassword = (cookie: string, form: Record<string, string>, deploy: Env = DEPLOY) => ui('/ui/password', { method: 'POST', form, cookie }, deploy)
const SAME_PASSWORD = { current: 'test-token', next: NEW, again: NEW }

/** Changes the password the way the owner does and returns the new session cookie. */
async function changed(): Promise<string> {
	const res = await changePassword(await signIn(), SAME_PASSWORD)
	expect(res.status).toBe(200)
	return cookiePair(res)
}

describe('changing the page password', () => {
	it('stores PBKDF2 at the edge\'s cap with a random salt, never the password, and signs this browser in again', async () => {
		const res = await changePassword(await signIn(), SAME_PASSWORD)
		expect(res.status).toBe(200)
		expect(await res.clone().text()).toContain('may ask you to sign in again for that long')
		const [row] = (await stored()) as Record<string, unknown>[]
		expect(row).toMatchObject({ pw_iterations: PASSWORD_ITERATIONS, pw_hash: expect.stringMatching(/^[0-9a-f]{64}$/), pw_salt: expect.stringMatching(/^[0-9a-f]{32}$/), pw_secret: expect.stringMatching(/^[0-9a-f]{64}$/) })
		expect(PASSWORD_ITERATIONS).toBe(100_000)
		expect(JSON.stringify(row)).not.toContain(NEW)
		expect((await ui('/ui/accounts/default', { cookie: cookiePair(res) })).status).toBe(200)
	})

	it('signs in with the new password afterwards and refuses the API token on the pages', async () => {
		await changed()
		const good = await ui('/ui/login', { method: 'POST', form: { token: NEW } })
		expect([good.status, good.headers.get('Location')]).toEqual([303, '/ui/accounts/default'])
		expect((await ui('/ui/accounts/default', { cookie: cookiePair(good) })).status).toBe(200)
		const old = await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } })
		expect([old.status, old.headers.get('Set-Cookie')]).toEqual([401, null])
		const page = await readPage(old)
		expect(page.error).toBe('That password was not accepted.')
		expect(page.text).toContain('>Password<')
		expect(page.text).toContain('Changing the password ends every session')
	})

	it('does not trim the password it checks, and does not take the API token\'s trimmed form', async () => {
		await changed()
		for (const typed of [` ${NEW}`, `${NEW}\n`, '']) expect((await ui('/ui/login', { method: 'POST', form: { token: typed } })).status).toBe(401)
	})

	it('ends every other session, which the old secret keyed', async () => {
		const before = await signIn()
		expect((await ui('/ui/accounts/default', { cookie: before })).status).toBe(200)
		const after = await changed()
		expect((await ui('/ui/accounts/default', { cookie: before })).status).toBe(401)
		expect((await ui('/ui/accounts/default', { cookie: after })).status).toBe(200)
	})

	it('changes again with the stored password as the current one, and makes every earlier session end', async () => {
		const first = await changed()
		const second = await changePassword(first, { current: NEW, next: 'another-long-password', again: 'another-long-password' })
		expect(second.status).toBe(200)
		expect((await ui('/ui/accounts/default', { cookie: first })).status).toBe(401)
		expect((await ui('/ui/login', { method: 'POST', form: { token: NEW } })).status).toBe(401)
		expect((await ui('/ui/login', { method: 'POST', form: { token: 'another-long-password' } })).status).toBe(303)
	})

	it('keeps the API token as the handshake bearer and the agent key of a shared deploy', async () => {
		await changed()
		expect((await api('/internal/handshake')).status).not.toBe(401)
		expect((await api('/v1/version')).status).toBe(200)
		expect((await api('/v1/accounts/default/chats', { env: SHARED })).status).toBe(200)
	})

	it('takes a form with no fields at all as empty ones, and refuses it', async () => {
		const cookie = await signIn()
		expect((await changePassword(cookie, {})).status).toBe(400)
		expect(await stored()).toEqual([])
	})

	it('refuses a wrong current password with 403 and changes nothing', async () => {
		const res = await changePassword(await signIn(), { ...SAME_PASSWORD, current: 'not-the-password' })
		expect(res.status).toBe(403)
		expect(await res.text()).toContain('The current password is not right.')
		expect(await stored()).toEqual([])
		expect((await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } })).status).toBe(303)
	})

	it('refuses a new password that is too short, too long, or typed differently the second time', async () => {
		const cookie = await signIn()
		const short = await changePassword(cookie, { current: 'test-token', next: 'short', again: 'short' })
		expect(short.status).toBe(400)
		expect(await short.text()).toContain('at least 12 characters')
		const long = 'x'.repeat(MAX_PASSWORD_LENGTH + 1)
		expect((await changePassword(cookie, { current: 'test-token', next: long, again: long })).status).toBe(400)
		const differ = await changePassword(cookie, { current: 'test-token', next: NEW, again: `${NEW}x` })
		expect(differ.status).toBe(400)
		expect(await differ.text()).toContain('The two new passwords differ.')
		expect(await changePassword(cookie, { current: 'test-token', next: NEW })).toMatchObject({ status: 400 }) // no second field
		expect(await stored()).toEqual([])
	})

	it('needs a session, this site, and a deploy that signs in with the password', async () => {
		const cookie = await signIn()
		expect((await changePassword('', SAME_PASSWORD)).status).toBe(401)
		for (const init of [{ origin: 'https://evil.test' }, { site: 'cross-site' }, { site: null, origin: null }]) {
			expect((await ui('/ui/password', { method: 'POST', form: SAME_PASSWORD, cookie, ...init }, DEPLOY)).status).toBe(403)
		}
		expect((await ui('/ui/password', { cookie }, DEPLOY)).status).toBe(404) // a GET is no route
		certs()
		const access = withEnv({ ACCESS_TEAM_DOMAIN: 'signin', ACCESS_AUD: AUD })
		expect((await ui('/ui/password', { method: 'POST', form: SAME_PASSWORD, headers: { 'Cf-Access-Jwt-Assertion': await token() } }, access)).status).toBe(404)
		expect(await stored()).toEqual([])
	})

	it('writes one row to change the password and none to refuse one, and a page view reads two rows for the sign-in state', async () => {
		const counts = await inDefault(async (account) => {
			const step = async (run: () => unknown) => {
				const before = account.sql.counts
				await run()
				return { written: account.sql.counts.written - before.written, read: account.sql.counts.read - before.read }
			}
			return {
				wrong: await step(() => account.execute('pages.password', { current: 'nope', next: NEW }, PAGES_CALLER)),
				changed: await step(() => account.execute('pages.password', { current: 'test-token', next: NEW }, PAGES_CALLER)),
				view: await step(() => account.deploymentAuth()),
				status: await step(() => account.execute('auth.status', {}, PAGES_CALLER)),
			}
		})
		expect(counts.wrong.written).toBe(0)
		expect(counts.changed.written).toBe(1)
		expect(counts.view).toEqual({ written: 0, read: 2 })
		expect(counts.status.written).toBe(0)
	})
})

describe('the throttle on a stored password', () => {
	const attempt = (password: string) => inDefault((account) => account.signIn(password))

	it('lets the owner make five wrong attempts at once, then refuses even the right password until the wait is over', async () => {
		await changed()
		for (let i = 0; i < 5; i++) expect(await attempt('wrong-wrong-wrong')).toEqual({ outcome: 'wrong' })
		expect(await attempt(NEW)).toEqual({ outcome: 'wait', seconds: expect.any(Number) })
		const res = await ui('/ui/login', { method: 'POST', form: { token: NEW } })
		expect([res.status, res.headers.get('Retry-After'), res.headers.get('Set-Cookie')]).toEqual([429, expect.stringMatching(/^\d+$/), null])
		expect((await readPage(res)).error).toMatch(/^Too many attempts\. Try again in \d+ seconds\.$/)
	})

	it('never makes a caller wait more than 30 seconds, whatever a stranger sends, and costs no rows and no derivation to refuse', async () => {
		await changed()
		const waits = await inDefault(async (account) => {
			const outcomes: unknown[] = []
			for (let i = 0; i < 40; i++) outcomes.push(await account.signIn('wrong-wrong-wrong'))
			const before = account.sql.counts
			const started = performance.now()
			for (let i = 0; i < 500; i++) outcomes.push(await account.signIn('wrong-wrong-wrong'))
			return { outcomes, written: account.sql.counts.written - before.written, read: account.sql.counts.read - before.read, ms: performance.now() - started }
		})
		const seconds = (waits.outcomes as { outcome: string; seconds?: number }[]).flatMap(({ outcome, seconds: wait }) => (outcome === 'wait' ? [wait as number] : []))
		expect(seconds.length).toBeGreaterThan(500)
		expect(Math.max(...seconds)).toBeLessThanOrEqual(30)
		expect(waits.written).toBe(0)
		expect(waits.read).toBe(500) // the stored row, once per refusal; no derivation (500 of them would take far longer)
	})

	it('lets the owner in when the wait is over, and forgets the failures', async () => {
		await changed()
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(1_000_000)
		for (let i = 0; i < 5; i++) await attempt('wrong-wrong-wrong')
		expect(await attempt(NEW)).toMatchObject({ outcome: 'wait', seconds: 1 })
		vi.setSystemTime(1_000_000 + 1000)
		expect(await attempt(NEW)).toMatchObject({ outcome: 'ok' })
		for (let i = 0; i < 4; i++) expect(await attempt('wrong-wrong-wrong')).toEqual({ outcome: 'wrong' }) // the count started again
	})

	it('takes a sign-in with no password field as an empty password', async () => {
		await changed()
		expect((await ui('/ui/login', { method: 'POST', form: {} })).status).toBe(401)
	})

	it('does not throttle the API token, which is long and random and has no derivation to protect', async () => {
		for (let i = 0; i < 30; i++) expect((await ui('/ui/login', { method: 'POST', form: { token: 'wrong' } })).status).toBe(401)
		expect((await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } })).status).toBe(303)
	})

	it('shares one count between sign-in and the change of password, so a signed-in session cannot guess either', async () => {
		const cookie = await changed()
		for (let i = 0; i < 5; i++) expect((await changePassword(cookie, { current: 'wrong-wrong-wrong', next: NEW, again: NEW })).status).toBe(403)
		const sixth = await changePassword(cookie, { current: NEW, next: 'yet-another-password', again: 'yet-another-password' })
		expect([sixth.status, sixth.headers.get('Retry-After')]).toEqual([429, expect.stringMatching(/^\d+$/)])
		expect((await ui('/ui/login', { method: 'POST', form: { token: NEW } })).status).toBe(429)
	})
})

describe('the password check', () => {
	it('takes the API token while no password is stored, and keys the session by it', async () => {
		await inDefault(async (account) => {
			const throttle = new Throttle()
			expect(await checkPassword(account.sql, throttle, 'test-token', 0, 'test-token')).toEqual({ outcome: 'ok', secret: 'test-token' })
			expect(await checkPassword(account.sql, throttle, 'nope', 0, 'test-token')).toEqual({ outcome: 'wrong' })
		})
	})

	it('refuses a password longer than any stored one without counting it or deriving', async () => {
		await changed()
		await inDefault(async (account) => {
			const throttle = new Throttle()
			for (let i = 0; i < 20; i++) expect(await checkPassword(account.sql, throttle, 'x'.repeat(MAX_PASSWORD_LENGTH + 1), 0, 'test-token')).toEqual({ outcome: 'wrong' })
			expect(throttle.begin(0)).toBe(0)
		})
	})

	it('takes a value that is not text from the RPC as a wrong password', async () => {
		await changed()
		expect(await inDefault((account) => account.signIn(42))).toEqual({ outcome: 'wrong' })
	})

	it('makes a different salt, hash and secret for the same password each time', async () => {
		await inDefault(async (account) => {
			await savePassword(account.sql, 'test-token', NEW, 1)
			const first = (await pageAuthState(account.sql, 'test-token')).password
			await savePassword(account.sql, 'test-token', NEW, 2)
			const second = (await pageAuthState(account.sql, 'test-token')).password
			expect([first?.salt === second?.salt, first?.hash === second?.hash, first?.secret === second?.secret]).toEqual([false, false, false])
		})
	})
})

const enable = (headers: Record<string, string>, form: Record<string, string>, cookie?: string, deploy: Env = DEPLOY) => ui('/ui/access/enable', { method: 'POST', form, cookie, headers }, deploy)
const SETTINGS = { team: 'signin', audience: AUD, emails: '' }

describe('turning on Cloudflare sign-in from the pages', () => {
	it('saves when the request carries a valid token under the submitted settings, and the pages then sign in through Access', async () => {
		certs()
		const cookie = await signIn()
		const res = await enable({ 'Cf-Access-Jwt-Assertion': await token() }, SETTINGS, cookie)
		expect([res.status, res.headers.get('Location')]).toEqual([303, '/ui/accounts/default'])
		const [row] = (await stored()) as Record<string, unknown>[]
		expect(row).toMatchObject({ team: 'signin', audience: AUD, emails: '', pw_hash: null })
		const headers = { 'Cf-Access-Jwt-Assertion': await token() }
		expect((await ui('/ui/accounts/default', { headers }, DEPLOY)).status).toBe(200)
		expect((await ui('/ui/accounts/default', { cookie }, DEPLOY)).status).toBe(403) // the password session no longer signs in
		const closed = await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } }, DEPLOY)
		expect([closed.status, closed.headers.get('Set-Cookie')]).toEqual([404, null])
	})

	it('takes a form with no fields at all as empty ones, and refuses it', async () => {
		certs()
		expect((await enable({ 'Cf-Access-Jwt-Assertion': await token() }, {}, await signIn())).status).toBe(400)
		expect(await stored()).toEqual([])
	})

	it('saves nothing when the request carries no token, and says how to set it up', async () => {
		certs()
		const res = await enable({}, SETTINGS, await signIn())
		expect(res.status).toBe(403)
		const text = await res.text()
		expect(text).toContain('did not vouch for this request')
		expect(await stored()).toEqual([])
		expect((await ui('/ui/accounts/default', { cookie: await signIn() })).status).toBe(200) // still the password
	})

	it('saves nothing for a token that is for another audience, another team, or an email the list leaves out', async () => {
		certs()
		const cookie = await signIn()
		const wrongAudience = await enable({ 'Cf-Access-Jwt-Assertion': await token(OTHER_AUD) }, SETTINGS, cookie)
		expect(wrongAudience.status).toBe(403)
		const wrongTeam = await enable({ 'Cf-Access-Jwt-Assertion': await token() }, { ...SETTINGS, team: 'someone-else' }, cookie)
		expect(wrongTeam.status).toBe(403)
		const unlisted = await enable({ 'Cf-Access-Jwt-Assertion': await token() }, { ...SETTINGS, emails: 'other@example.test' }, cookie)
		expect(unlisted.status).toBe(403)
		expect(await stored()).toEqual([])
	})

	it('keeps the email list it was saved with', async () => {
		certs()
		await enable({ 'Cf-Access-Jwt-Assertion': await token() }, { ...SETTINGS, emails: ' Owner@Example.test ' }, await signIn())
		const headers = { 'Cf-Access-Jwt-Assertion': await token() }
		expect((await ui('/ui/accounts/default', { headers }, DEPLOY)).status).toBe(200)
		expect((await ui('/ui/accounts/default', { headers: { 'Cf-Access-Jwt-Assertion': await token(AUD, { email: 'x@example.test' }) } }, DEPLOY)).status).toBe(403)
		const page = await (await ui('/ui/accounts/default', { headers }, DEPLOY)).text()
		expect(page).toContain('Only owner@example.test can sign in.')
	})

	it.each([
		['half-set', { team: 'signin', audience: '', emails: '' }],
		['half-set', { team: '', audience: '', emails: '' }],
		['bad-team-domain', { team: 'pages.example.com', audience: AUD, emails: '' }],
		['bad-audience', { team: 'signin', audience: 'short', emails: '' }],
		['bad-emails', { team: 'signin', audience: AUD, emails: 'nobody' }],
		['emails-without-access', { team: '', audience: '', emails: 'a@example.test' }],
	] as [PagesProblem, Record<string, string>][])('refuses %s with the rule\'s own words, before it asks Access anything', async (problem, form) => {
		const fetching = certs()
		const res = await enable({ 'Cf-Access-Jwt-Assertion': await token() }, form, await signIn())
		expect(res.status).toBe(400)
		expect(await res.text()).toContain(PAGES_PROBLEM_TEXT[problem])
		expect(fetching).not.toHaveBeenCalled()
		expect(await stored()).toEqual([])
	})

	it('needs a session and this site', async () => {
		certs()
		const headers = { 'Cf-Access-Jwt-Assertion': await token() }
		expect((await enable(headers, SETTINGS)).status).toBe(401)
		for (const init of [{ origin: 'https://evil.test' }, { site: 'cross-site' }]) {
			expect((await ui('/ui/access/enable', { method: 'POST', form: SETTINGS, cookie: await signIn(), headers, ...init }, DEPLOY)).status).toBe(403)
		}
		expect(await stored()).toEqual([])
	})

	it('is not offered when the deploy sets Access, and its settings win over the stored ones', async () => {
		certs()
		await inDefault((account) => saveAccess(account.sql, 'test-token', { team: 'stored-team', audience: OTHER_AUD, emails: '' }, 1))
		forgetDeploymentAuth()
		const deploy = withEnv({ ACCESS_TEAM_DOMAIN: 'signin', ACCESS_AUD: AUD })
		const headers = { 'Cf-Access-Jwt-Assertion': await token() }
		const res = await ui('/ui/accounts/default', { headers }, deploy)
		expect(res.status).toBe(200)
		const text = await res.text()
		expect(text).toContain('set by the Worker settings')
		expect(text).not.toMatch(/Turn on Cloudflare|Turn off Cloudflare|Change password/)
		expect((await enable(headers, { ...SETTINGS, audience: OTHER_AUD }, undefined, deploy)).status).toBe(404)
		const disable = await ui('/ui/access/disable', { method: 'POST', form: { confirm: 'on' }, headers }, deploy)
		expect(disable.status).toBe(409)
		expect((await stored()) as unknown[]).toHaveLength(1) // not cleared
	})

	it('lets a deploy\'s broken setting close the pages whatever is stored', async () => {
		await inDefault((account) => saveAccess(account.sql, 'test-token', { team: 'signin', audience: AUD, emails: '' }, 1))
		forgetDeploymentAuth()
		const res = await ui('/ui', {}, withEnv({ ACCESS_TEAM_DOMAIN: 'only-team' }))
		expect(res.status).toBe(500)
	})
})

describe('turning Cloudflare sign-in off', () => {
	async function turnedOn(): Promise<Record<string, string>> {
		certs()
		await enable({ 'Cf-Access-Jwt-Assertion': await token() }, SETTINGS, await signIn())
		return { 'Cf-Access-Jwt-Assertion': await token() }
	}

	it('needs the box ticked, and then returns the pages to the password, the stored one if there is one', async () => {
		const headers = await turnedOn()
		const unticked = await ui('/ui/access/disable', { method: 'POST', form: {}, headers }, DEPLOY)
		expect(unticked.status).toBe(400)
		expect((await ui('/ui/accounts/default', { headers }, DEPLOY)).status).toBe(200) // still on
		const res = await ui('/ui/access/disable', { method: 'POST', form: { confirm: 'on' }, headers }, DEPLOY)
		expect(res.status).toBe(200)
		expect(await res.text()).toContain('sign in with the password again')
		expect((await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } }, DEPLOY)).status).toBe(303)
		expect((await ui('/ui/accounts/default', { headers }, DEPLOY)).status).toBe(401)
	})

	it('keeps a stored password through turning Access on and off', async () => {
		await changed()
		certs()
		const cookie = (await ui('/ui/login', { method: 'POST', form: { token: NEW } })).headers.get('Set-Cookie') ?? ''
		await enable({ 'Cf-Access-Jwt-Assertion': await token() }, SETTINGS, cookie.split(';')[0])
		const headers = { 'Cf-Access-Jwt-Assertion': await token() }
		await ui('/ui/access/disable', { method: 'POST', form: { confirm: 'on' }, headers }, DEPLOY)
		expect((await ui('/ui/login', { method: 'POST', form: { token: NEW } })).status).toBe(303)
		expect((await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } })).status).toBe(401)
	})

	it('is only a route while Access is on', async () => {
		expect((await ui('/ui/access/disable', { method: 'POST', form: { confirm: 'on' }, cookie: await signIn() })).status).toBe(404)
	})

	it('needs a token under the stored settings', async () => {
		await turnedOn()
		expect((await ui('/ui/access/disable', { method: 'POST', form: { confirm: 'on' } }, DEPLOY)).status).toBe(403)
		expect((await stored()) as unknown[]).toHaveLength(1)
	})
})

describe('the sign-in section of the account page', () => {
	const forms = async (res: Response) => (await readPage(res)).forms.filter((form) => /password|Cloudflare/i.test(form))

	it('offers both forms while the installer\'s password is the one, and says what it is', async () => {
		const res = await ui('/ui/accounts/default', { cookie: await signIn() })
		expect(await forms(res.clone())).toEqual(['Change password -> /ui/password', 'Turn on Cloudflare sign-in -> /ui/access/enable'])
		const text = await res.text()
		expect(text).toContain('the password the installer made')
		expect(text).toContain('<code>example.test/ui</code>')
		expect(text).toContain('replace the API token secret (<code>pnpm run setup --rotate</code>): the pages then sign in with the new secret again. That does not touch the agent')
		expect(text).not.toContain('only by setting ACCESS_TEAM_DOMAIN')
	})

	it('says when the password was changed, and never shows the hash, the secret or the audience', async () => {
		await changed()
		const cookie = cookiePair(await ui('/ui/login', { method: 'POST', form: { token: NEW } }))
		const text = plain(await (await ui('/ui/accounts/default', { cookie })).text())
		expect(text).toMatch(/You changed the password \d{4}-\d\d-\d\d \d\d:\d\d UTC\./)
		const [row] = (await stored()) as { pw_hash: string; pw_secret: string; pw_salt: string }[]
		for (const secret of [row?.pw_hash, row?.pw_secret, row?.pw_salt, NEW]) expect(text).not.toContain(secret)
	})

	it('offers the turn-off form while Access is on and the owner set it', async () => {
		certs()
		await enable({ 'Cf-Access-Jwt-Assertion': await token() }, SETTINGS, await signIn())
		const headers = { 'Cf-Access-Jwt-Assertion': await token() }
		const res = await ui('/ui/accounts/default', { headers }, DEPLOY)
		expect(await forms(res.clone())).toEqual(['Turn off Cloudflare sign-in -> /ui/access/disable'])
		const text = await res.text()
		expect(text).toContain('Cloudflare sign-in is on')
		expect(text).not.toContain(AUD)
	})

	it('says Access is on even when the status it was handed has no stored setting yet', () => {
		const status = { state: { kind: 'unpaired' } as const, sync: undefined as never, apiKeys: [], pickableChats: [], pageAuth: { password: null, access: null } }
		const text = accountPage('default', status, { mode: 'read-only' }, { mode: 'split' }, 'access', { setBy: 'owner', host: 'h.test' }).text
		expect(text).toContain('Cloudflare sign-in is on. Anyone the Access policy lets through can sign in.')
	})

	it('points another account at the default account\'s page', async () => {
		const res = await ui('/ui/accounts/other-sign-in', { cookie: await signIn() })
		expect(await forms(res.clone())).toEqual([])
		expect(await res.text()).toContain('How the pages sign in belongs to the deployment')
	})
})

describe('what is never written down', () => {
	it('keeps the password, its hash and the session secret out of every log line and every response body', async () => {
		const lines = captureLogs()
		const cookie = await signIn()
		const responses = [await changePassword(cookie, { ...SAME_PASSWORD, current: 'wrong-current-password' })]
		const ok = await changePassword(cookie, SAME_PASSWORD)
		responses.push(ok)
		responses.push(await ui('/ui/login', { method: 'POST', form: { token: NEW } }))
		responses.push(await ui('/ui/login', { method: 'POST', form: { token: 'a-wrong-guess-here' } }))
		responses.push(await ui('/ui/accounts/default', { cookie: cookiePair(ok) }))
		const status = await runCommand(env, 'default', 'auth.status', {}, PAGES_CALLER)
		const [row] = (await stored()) as { pw_hash: string; pw_secret: string; pw_salt: string }[]
		const everything = JSON.stringify(lines) + JSON.stringify(status) + (await Promise.all(responses.map((res) => res.text()))).join('')
		for (const secret of [NEW, 'wrong-current-password', 'a-wrong-guess-here', row?.pw_hash, row?.pw_secret, row?.pw_salt]) expect(everything).not.toContain(secret as string)
		expect(lines.filter((line) => line.kind === 'command').map((line) => line.name)).toEqual(expect.arrayContaining(['pages.password', 'auth.status']))
		expect(JSON.stringify(status)).toMatch(/"pageAuth":\{"password":\{"changedAt":"\d{4}-/)
	})

	it('reports the stored Access setting by who may sign in, never by the audience', async () => {
		await inDefault((account) => saveAccess(account.sql, 'test-token', { team: 'Signin', audience: AUD, emails: 'A@example.test, b@example.test' }, 5))
		const status = await inDefault((account) => pageAuthStatus(account.sql, 'test-token'))
		expect(status).toEqual({ password: null, access: { issuer: ISSUER, emails: ['a@example.test', 'b@example.test'], changedAt: '1970-01-01T00:00:00.005Z' } })
		expect(JSON.stringify(status)).not.toContain(AUD)
	})

	it('reads a damaged stored Access setting as no setting, and the pages stay on the password', async () => {
		await inDefault((account) => saveAccess(account.sql, 'test-token', { team: 'not a team', audience: 'x', emails: '' }, 5))
		forgetDeploymentAuth()
		expect((await inDefault((account) => pageAuthStatus(account.sql, 'test-token'))).access).toBeNull()
		expect((await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } }, DEPLOY)).status).toBe(303)
	})
})

describe('the commands', () => {
	const run = (name: 'pages.password' | 'pages.access.enable' | 'pages.access.disable', params: unknown) => runCommand(env, 'default', name, params, PAGES_CALLER)

	it('refuse a caller that does not carry admin', async () => {
		for (const name of ['pages.password', 'pages.access.enable', 'pages.access.disable'] as const) expect(await runCommand(env, 'default', name, {}, { scopes: ['read', 'sync'], keyId: null })).toMatchObject({ ok: false, code: 'forbidden' })
	})

	it('validate the Access setting again, whoever sends it', async () => {
		expect(await run('pages.access.enable', { team: '', audience: '' })).toEqual({ ok: false, code: 'params', error: PAGES_PROBLEM_TEXT['half-set'] })
		expect(await run('pages.access.enable', { team: 'a.b.c', audience: AUD })).toEqual({ ok: false, code: 'params', error: PAGES_PROBLEM_TEXT['bad-team-domain'] })
		expect(await stored()).toEqual([])
		expect(await run('pages.access.enable', { team: ' pages ', audience: ` ${AUD} ` })).toEqual({ ok: true, value: { enabled: true } })
		expect(await run('pages.access.disable', {})).toEqual({ ok: true, value: { disabled: true } })
		expect(await run('pages.access.disable', {})).toEqual({ ok: true, value: { disabled: true } }) // again, with nothing to clear
	})

	it('answer a wrong current password with an outcome, not an error', async () => {
		expect(await run('pages.password', { current: 'nope', next: NEW })).toEqual({ ok: true, value: { outcome: 'wrong' } })
		expect(await run('pages.password', { current: 'test-token', next: 'short' })).toMatchObject({ ok: false, code: 'params' })
	})
})

describe('a lookup that fails', () => {
	it('answers the pages with one notice and writes the one line the lookup wrote', async () => {
		const lines = captureLogs()
		const broken = withEnv({ ACCOUNT: { getByName: () => ({ deploymentAuth: () => Promise.reject(new Error('object reset')) }) } })
		const res = await ui('/ui', {}, broken)
		expect(res.status).toBe(500)
		expect(await res.text()).toContain('Try again in a minute')
		expect(lines).toEqual([expect.objectContaining({ kind: 'unexpected', surface: 'api' })])
	})
})

describe('replacing API_TOKEN resets the pages', () => {
	const ROTATED = 'rotated-api-token-value'
	const setObjectToken = (value: string) => inDefault((account) => { (account as unknown as { env: Record<string, unknown> }).env.API_TOKEN = value })
	const rotate = async (extra: Record<string, unknown> = {}): Promise<Env> => {
		await setObjectToken(ROTATED)
		forgetDeploymentAuth()
		return withEnv({ API_TOKEN: ROTATED, ...extra })
	}
	afterEach(() => setObjectToken('test-token'))
	const login = (password: string, deploy: Env) => ui('/ui/login', { method: 'POST', form: { token: password } }, deploy)

	it('signs in with the new API token after a stored password was lost, and keeps the row', async () => {
		await changed()
		expect((await login(NEW, DEPLOY)).status).toBe(303)
		const deploy = await rotate()
		const res = await login(ROTATED, deploy)
		expect([res.status, res.headers.get('Location')]).toEqual([303, '/ui/accounts/default'])
		expect((await ui('/ui/accounts/default', { cookie: cookiePair(res) }, deploy)).status).toBe(200)
		expect((await login(NEW, deploy)).status).toBe(401)
		expect((await stored()) as unknown[]).toHaveLength(1)
	})

	it('returns to the password when a stored Access setting no longer works', async () => {
		await inDefault((account) => saveAccess(account.sql, 'test-token', { team: 'signin', audience: AUD, emails: '' }, 1))
		forgetDeploymentAuth()
		expect((await ui('/ui', {}, DEPLOY)).status).toBe(403) // Access is in force: no password form
		const deploy = await rotate()
		expect((await ui('/ui', {}, deploy)).status).toBe(200)
		expect((await login(ROTATED, deploy)).status).toBe(303)
	})

	it('keeps the stored password and Access setting while the API token stays', async () => {
		await changed()
		forgetDeploymentAuth()
		expect((await login(NEW, DEPLOY)).status).toBe(303)
		expect((await login('test-token', DEPLOY)).status).toBe(401)
	})

	it('does not bring the old half back when the owner saves under the new token', async () => {
		await changed()
		const deploy = await rotate()
		certs()
		await inDefault((account) => saveAccess(account.sql, ROTATED, { team: 'signin', audience: AUD, emails: '' }, 2))
		forgetDeploymentAuth()
		const row = ((await stored()) as Record<string, unknown>[])[0]
		expect(row?.pw_hash).toBeNull()
		expect((await ui('/ui', {}, deploy)).status).toBe(403) // only the new Access setting is in force
	})

	it('treats a row stored with no digest as bound to the API token', async () => {
		await inDefault((_account, sql) => sql.exec("INSERT INTO page_auth (id, team, audience, emails, access_changed_at) VALUES (1, 'signin', ?, '', 1)", AUD))
		forgetDeploymentAuth()
		expect((await inDefault((account) => pageAuthStatus(account.sql, 'test-token'))).access).not.toBeNull()
		expect((await inDefault((account) => pageAuthStatus(account.sql, ROTATED))).access).not.toBeNull() // no digest to compare, so it stays
	})

	it('keeps the pages open for AGENT_TOKEN equal to API_TOKEN while a stored password is in force, and closes them otherwise', async () => {
		await changed()
		forgetDeploymentAuth()
		const same = withEnv({ AGENT_TOKEN: 'test-token' })
		const open = await login(NEW, same)
		expect(open.status).toBe(303)
		const deploy = await rotate({ AGENT_TOKEN: ROTATED })
		expect((await ui('/ui', {}, deploy)).status).toBe(500) // the stored password is not in force under the new token
	})
})
