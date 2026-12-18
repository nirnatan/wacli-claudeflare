import { env, exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandName, CommandResult } from '../src/commands/registry'
import { realConsole } from '../src/log'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import { api, captureLogs, JID, later, seedAccount, seedPaired, useFake } from './helpers'
import { decodeQr, inObject, ORIGIN, plain, post, readPage, signIn, ui } from './ui-helpers'
import { INITIAL_SYNC_STATE, SyncStateStore } from '../src/wa/sync-state'

const PHONE = '15550001111'
const PAIRED_AT = Date.UTC(2026, 11, 13, 10, 30)
const text = async (res: Response) => plain(await res.text())

// the shape of a real WhatsApp QR: a ref, then three base64 keys, about 280 characters
const REAL_QR = `2@${'r'.repeat(140)},${'n'.repeat(43)}=,${'i'.repeat(43)}=,${'a'.repeat(43)}=`

/** An env whose account object answers every command with `answer`, as a Durable Object that was reset or is overloaded would. */
const withAccount = (answer: (name: CommandName) => Promise<CommandResult<CommandName>>): Env => ({
	...env,
	ACCOUNT: { getByName: () => ({ execute: answer }) } as unknown as Env['ACCOUNT'],
})

const cancelForm = (name: string) => `Cancel -> /ui/accounts/${name}/cancel`

afterEach(() => {
	vi.useRealTimers()
})

describe('sign-in', () => {
	it('shows one form with a password field when signed out', async () => {
		const res = await ui('/ui')
		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		const page = await readPage(res)
		expect(page).toMatchObject({ title: 'Sign in', refreshes: false, forms: ['Sign in -> /ui/login'] })
		expect(page.text).toContain('<input type="password" name="token"')
	})

	it('says signing out ends the session in this browser only, and that rotating the token ends them all', async () => {
		const page = await text(await ui('/ui'))
		expect(page).toContain('in this browser only')
		expect(page).toContain('Rotating the API token ends every session')
	})

	it('sets a stateless session cookie that does not contain the token, then redirects to the default account', async () => {
		const res = await ui('/ui/login', { method: 'POST', form: { token: 'test-token' } })
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui/accounts/default')
		const cookie = res.headers.get('Set-Cookie') ?? ''
		expect(cookie).toMatch(/^wacli_session=\d+\.[0-9a-f]{64}; HttpOnly; Secure; SameSite=Strict; Path=\/ui; Max-Age=3600$/)
		expect(cookie).not.toContain('test-token')
	})

	it('redirects a signed-in visitor from /ui to the default account', async () => {
		const res = await ui('/ui', { cookie: await signIn() })
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui/accounts/default')
	})

	it.each([['a wrong token', { token: 'nope' }], ['no token field', {}], ['an empty token', { token: '' }]])('answers 401 with a generic message for %s', async (_case, form) => {
		const res = await ui('/ui/login', { method: 'POST', form })
		expect(res.status).toBe(401)
		expect(res.headers.get('Set-Cookie')).toBeNull()
		const page = await readPage(res)
		expect(page.error).toBe('That token was not accepted.')
		expect(page.text).not.toContain('nope')
	})

	it('signs out by clearing the cookie', async () => {
		const res = await post('/ui/logout-session', await signIn())
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui')
		expect(res.headers.get('Set-Cookie')).toBe('wacli_session=; HttpOnly; Secure; SameSite=Strict; Path=/ui; Max-Age=0')
	})

	it('fails closed when the API token is not configured', async () => {
		const res = await ui('/ui', {}, { ...env, API_TOKEN: '' })
		expect(res.status).toBe(500)
		expect((await readPage(res)).title).toBe('Server misconfigured')
	})
})

describe('CSRF check', () => {
	const signInWith = (origin: string | null, site: string | null) => ui('/ui/login', { method: 'POST', form: { token: 'test-token' }, origin, site })

	it.each([
		['the page Origin', ORIGIN],
		['Origin: null, as under a strict referrer policy', 'null'],
		['no Origin', null],
	])('accepts a same-origin form post with %s', async (_case, origin) => {
		const res = await signInWith(origin, 'same-origin')
		expect(res.status).toBe(303)
		expect(res.headers.get('Set-Cookie')).toMatch(/^wacli_session=/)
	})

	it.each([
		['cross-site', ORIGIN],
		['cross-site', 'null'],
		['cross-site', 'https://evil.test'],
		['same-site', ORIGIN],
		['same-site', 'https://sub.example.test'],
		['none', ORIGIN],
		['same-origin', 'https://evil.test'],
		['same-origin', 'http://example.test'],
	])('refuses Sec-Fetch-Site: %s with Origin %s and sets no cookie', async (site, origin) => {
		const res = await signInWith(origin, site)
		expect(res.status).toBe(403)
		expect(res.headers.get('Set-Cookie')).toBeNull()
	})

	it.each([
		['the page Origin', ORIGIN, 303],
		['a foreign Origin', 'https://evil.test', 403],
		['the same host over http', 'http://example.test', 403],
		['no Origin', null, 403],
		['Origin: null', 'null', 403],
	])('without Sec-Fetch-Site, decides by Origin: %s', async (_case, origin, status) => {
		expect((await signInWith(origin, null)).status).toBe(status)
	})

	it('refuses every other cross-site POST even when signed in', async () => {
		const cookie = await signIn()
		for (const path of ['/ui/accounts/csrf/start', '/ui/accounts/csrf/cancel', '/ui/accounts/csrf/logout', '/ui/accounts/csrf/connect', '/ui/logout-session']) {
			expect((await ui(path, { method: 'POST', form: { method: 'qr' }, cookie, site: 'cross-site' })).status, path).toBe(403)
			expect((await ui(path, { method: 'POST', form: { method: 'qr' }, cookie, site: null, origin: 'https://evil.test' })).status, path).toBe(403)
		}
	})
})

describe('session cookie', () => {
	it('is required for every page and action', async () => {
		for (const path of ['/ui/accounts/default', '/ui/accounts?account=other']) expect((await ui(path)).status, path).toBe(401)
		for (const path of ['/ui/accounts/default/start', '/ui/accounts/default/cancel', '/ui/accounts/default/logout', '/ui/accounts/default/connect']) {
			expect((await post(path, undefined, { method: 'qr' })).status, path).toBe(401)
		}
	})

	it('rejects a cookie that is missing, malformed or has another name', async () => {
		for (const cookie of ['', 'wacli_session=', 'wacli_session=abc', 'other=1.2', 'wacli_session=9999999999.zz']) {
			expect((await ui('/ui/accounts/default', { cookie })).status, cookie).toBe(401)
		}
	})

	it('rejects a tampered signature and a tampered expiry', async () => {
		const cookie = await signIn()
		const [name, value] = cookie.split('=') as [string, string]
		const [expires, mac] = value.split('.') as [string, string]
		const flipped = `${mac.slice(0, -1)}${mac.endsWith('0') ? '1' : '0'}`
		expect((await ui('/ui/accounts/default', { cookie: `${name}=${expires}.${flipped}` })).status).toBe(401)
		expect((await ui('/ui/accounts/default', { cookie: `${name}=${Number(expires) + 3600}.${mac}` })).status).toBe(401)
	})

	it('stops working at its expiry', async () => {
		const cookie = await signIn()
		expect((await ui('/ui/accounts/default', { cookie })).status).toBe(200)
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(Date.now() + 3590_000)
		expect((await ui('/ui/accounts/default', { cookie })).status).toBe(200)
		vi.setSystemTime(Date.now() + 20_000)
		expect((await ui('/ui/accounts/default', { cookie })).status).toBe(401)
	})

	it('stops working when the API token is rotated', async () => {
		const cookie = await signIn()
		expect((await ui('/ui/accounts/default', { cookie }, { ...env, API_TOKEN: 'rotated-token' })).status).toBe(401)
	})

	it('is not a credential for the API', async () => {
		const res = await exports.default.fetch(new Request(`${ORIGIN}/v1/version`, { headers: { Cookie: await signIn() } }))
		expect(res.status).toBe(401)
	})
})

describe('routing', () => {
	it('answers 404 for unknown pages and methods without needing a session', async () => {
		for (const [method, path] of [['GET', '/ui/nope'], ['GET', '/ui/login'], ['PUT', '/ui/login'], ['DELETE', '/ui'], ['GET', '/ui/accounts/a/start'], ['POST', '/ui/accounts/a/other'], ['GET', '/ui/accounts/a/b/c']] as const) {
			const res = await ui(path, { method })
			expect(res.status, `${method} ${path}`).toBe(404)
			expect((await readPage(res)).title).toBe('Not found')
		}
	})

	it('switches account through the validated name', async () => {
		const cookie = await signIn()
		const res = await ui('/ui/accounts?account=work-2', { cookie })
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui/accounts/work-2')
	})

	it.each(['/ui/accounts', '/ui/accounts?account=Upper', '/ui/accounts?account=a.b', '/ui/accounts/Upper', '/ui/accounts/972501234567', `/ui/accounts?account=${'a'.repeat(33)}`])('rejects the account name in %s with 400', async (path) => {
		const res = await ui(path, { cookie: await signIn() })
		expect(res.status).toBe(400)
		expect((await readPage(res)).title).toBe('Invalid account name')
	})

	it('rejects a bad account name on an action too', async () => {
		expect((await post('/ui/accounts/Bad/start', await signIn(), { method: 'qr' })).status).toBe(400)
	})

	it('gives the account field the same rule the server applies', async () => {
		const page = await text(await ui('/ui/accounts/ui-rule', { cookie: await signIn() }))
		const [, maxLength, pattern] = /maxlength="(\d+)" pattern="([^"]+)"/.exec(page) ?? []
		const field = new RegExp(`^(?:${pattern})$`, 'v') // how a browser compiles a pattern attribute
		expect(page).toContain('no run of 7 or more digits, so a phone number cannot be a name')
		const cookie = await signIn()
		for (const name of ['a', 'work-2', '0-x', 'a'.repeat(32), 'a'.repeat(33), 'Upper', '-lead', 'a.b', 'under_score', '972501234567', 'x-1234567', '123456-7', 'a-123456']) {
			const server = (await ui(`/ui/accounts?account=${name}`, { cookie })).status === 303
			expect(field.test(name) && name.length <= Number(maxLength), name).toBe(server)
		}
	})

	it('leaves /v1 as it was', async () => {
		expect((await api('/v1/version', { token: null })).status).toBe(401)
		expect(await (await api('/v1/version')).json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', auth: { mode: 'shared' }, pages: { mode: 'password' } })
		const unknown = await api('/uix', { token: null })
		expect(unknown.status).toBe(401)
		expect(unknown.headers.get('Content-Security-Policy')).toBeNull()
		expect(await (await api('/v1/accounts/ui-v1/status')).json()).toMatchObject({ whatsapp: 'not_linked' })
	})
})

describe('when the account object fails', () => {
	it('turns a rejected command into an error page that keeps the security headers and hides the cause', async () => {
		const cookie = await signIn()
		const lines = captureLogs()
		const res = await ui('/ui/accounts/ui-reset', { cookie }, withAccount(() => Promise.reject(new Error('Durable Object reset because its code was updated'))))
		expect(lines).toEqual([{ kind: 'unexpected', surface: 'page', outcome: 'error', error: { code: 'internal', message: 'Durable Object reset because its code was updated' } }])
		expect(lines.methods).toEqual(['error'])
		vi.restoreAllMocks()
		expect(res.status).toBe(500)
		const page = await readPage(res)
		expect(page.title).toBe('Something went wrong')
		expect(page.text).not.toContain('Durable Object reset')
	})
})

describe('account page: unpaired', () => {
	it('offers both ways to pair under one heading, with no auto-refresh', async () => {
		const res = await ui('/ui/accounts/ui-fresh', { cookie: await signIn() })
		expect(res.status).toBe(200)
		const page = await readPage(res)
		expect(page).toMatchObject({ title: 'ui-fresh: Not paired', refreshes: false, error: undefined })
		expect(page.forms).toEqual([
			'Sign out -> /ui/logout-session',
			'Show a QR code -> /ui/accounts/ui-fresh/start',
			'Get a pairing code -> /ui/accounts/ui-fresh/start',
			'Turn sending on -> /ui/accounts/ui-fresh/mode',
			'Switch account -> /ui/accounts',
		])
		expect(page.text).toContain('name="phone"')
		expect(page.text).not.toMatch(/<\/h2>\s*<h2/)
	})
})

describe('QR pairing', () => {
	it('shows a QR that decodes to the one WhatsApp offered, refreshes itself, then links and pairs', async () => {
		const name = 'ui-qr'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr(REAL_QR)))
		const cookie = await signIn()
		const startedAt = Date.now()

		const started = await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		expect(started.status).toBe(303)
		expect(started.headers.get('Location')).toBe(`/ui/accounts/${name}`)

		const waiting = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(waiting).toMatchObject({ title: `${name}: Scan to pair`, refreshes: true })
		expect(waiting.forms).toContain(cancelForm(name))
		expect(REAL_QR.length).toBeGreaterThan(270)
		expect(decodeQr(waiting.text)).toBe(REAL_QR)
		expect(/<svg.*<\/svg>/s.exec(waiting.text)?.[0].length).toBeLessThan(10_000)

		await inObject(name, () => wa.last.offerQr('rotated-ref'))
		expect(decodeQr(await text(await ui(`/ui/accounts/${name}`, { cookie })))).toBe('rotated-ref')

		await inObject(name, () => wa.last.accept(JID))
		const linking = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(linking).toMatchObject({ title: `${name}: Linking`, refreshes: true })
		expect(linking.forms).not.toContain(cancelForm(name))
		expect(linking.text).not.toContain('<svg')

		await inObject(name, () => wa.last.close(515)) // restartRequired
		await vi.waitFor(() => expect(wa.sockets).toHaveLength(2))
		await inObject(name, () => wa.last.open())
		const paired = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(paired).toMatchObject({ title: `${name}: Paired`, refreshes: false })
		expect(paired.forms).toContain(`Check connection -> /ui/accounts/${name}/connect`)
		expect(paired.forms).toContain(`Log out this device -> /ui/accounts/${name}/logout`)
		expect(paired.text).toContain('+15550001111')
		const since = Date.parse(`${/since (\d{4}-\d\d-\d\d \d\d:\d\d) UTC\./.exec(paired.text)?.[1]?.replace(' ', 'T') ?? ''}Z`) // shown to the minute
		expect(since).toBeGreaterThanOrEqual(startedAt - (startedAt % 60_000))
		expect(since).toBeLessThanOrEqual(Date.now())
	})

	it('cancels a shown QR and returns to the unpaired page', async () => {
		const name = 'ui-qr-cancel'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		const cancelled = await post(`/ui/accounts/${name}/cancel`, cookie)
		expect(cancelled.status).toBe(303)
		expect(cancelled.headers.get('Location')).toBe(`/ui/accounts/${name}`)
		expect((await readPage(await ui(`/ui/accounts/${name}`, { cookie }))).title).toBe(`${name}: Not paired`)
		expect(wa.last.closed).toBe(true)
	})

	it('says so in plain words when the QR is too long to draw', async () => {
		const name = 'ui-qr-long'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('x'.repeat(3000))))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		const res = await ui(`/ui/accounts/${name}`, { cookie })
		expect(res.status).toBe(200)
		const page = await readPage(res)
		expect(page.error).toBe('WhatsApp offered a QR code too long to draw. Cancel and pair with a code instead.')
		expect(page.forms).toContain(cancelForm(name))
		expect(page.text).not.toContain('<svg')
	})
})

describe('cancel', () => {
	it('leaves a device that already linked alone, as a stale page would ask', async () => {
		const wa = new FakeWhatsApp()
		await seedPaired('ui-cancel-paired', JID, PAIRED_AT)
		await useFake('ui-cancel-paired', wa)
		const cookie = await signIn()
		const res = await post('/ui/accounts/ui-cancel-paired/cancel', cookie)
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui/accounts/ui-cancel-paired')
		expect(wa.sockets).toHaveLength(0)
		expect((await readPage(await ui('/ui/accounts/ui-cancel-paired', { cookie }))).title).toBe('ui-cancel-paired: Paired')
	})

	it('leaves a pairing the phone accepted to finish', async () => {
		const name = 'ui-cancel-linking'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		await inObject(name, () => wa.last.accept(JID))
		expect((await post(`/ui/accounts/${name}/cancel`, cookie)).status).toBe(303)
		expect((await readPage(await ui(`/ui/accounts/${name}`, { cookie }))).title).toBe(`${name}: Linking`)
	})

	it('shows the failure page when ending the pairing fails', async () => {
		const failing = withAccount(async () => ({ ok: false, code: 'internal', error: 'internal error' }))
		const res = await ui('/ui/accounts/ui-cancel-fails/cancel', { method: 'POST', form: {}, cookie: await signIn() }, failing)
		expect(res.status).toBe(500)
		expect((await readPage(res)).error).toBe('internal error')
	})
})

describe('QR pairing before WhatsApp offers a code', () => {
	it('says it is waiting, refreshes, and can be cancelled', async () => {
		const name = 'ui-qr-wait'
		await useFake(name, new FakeWhatsApp())
		const cookie = await signIn()
		const started = post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		await vi.waitFor(async () => expect((await readPage(await ui(`/ui/accounts/${name}`, { cookie }))).title).toBe(`${name}: Pairing`), { timeout: 10_000 }) // one request can take most of the default 1 s beside the other test files
		const waiting = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(waiting.refreshes).toBe(true)
		expect(waiting.text).toContain('Waiting for WhatsApp to offer a QR code.')
		expect(waiting.forms).toContain(cancelForm(name))
		expect((await post(`/ui/accounts/${name}/cancel`, cookie)).status).toBe(303)
		expect((await started).status).toBe(409)
		expect((await readPage(await ui(`/ui/accounts/${name}`, { cookie }))).title).toBe(`${name}: Not paired`)
	})
})

describe('pairing by code', () => {
	it('shows the request, then the code on every reload, then linking and paired', async () => {
		const name = 'ui-code'
		const wa = new FakeWhatsApp()
		let release = (_code: string) => {}
		await useFake(name, wa, (socket) => {
			socket.sendPairingRequest = () => new Promise<string>((resolve) => (release = resolve))
			later(() => socket.offerQr('ref-1'))
		})
		const cookie = await signIn()
		const started = post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: '+972 50-123 4567' })

		await vi.waitFor(async () => expect(await text(await ui(`/ui/accounts/${name}`, { cookie }))).toContain('being requested'), { timeout: 10_000 })
		const requesting = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(requesting).toMatchObject({ title: `${name}: Pairing`, refreshes: true })
		expect(requesting.forms).toContain(cancelForm(name))
		expect(wa.last.calls).toContain('code:972501234567')

		await inObject(name, () => release('ABCD1234'))
		const res = await started
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe(`/ui/accounts/${name}`)

		for (const tab of [1, 2]) {
			const page = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
			expect(page, `reload ${tab}`).toMatchObject({ title: `${name}: Enter the code`, refreshes: true })
			expect(page.forms).toContain(cancelForm(name))
			expect(page.text).toContain('ABCD 1234')
		}

		await inObject(name, () => wa.last.accept(JID))
		const linking = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(linking.title).toBe(`${name}: Linking`)
		expect(linking.forms).not.toContain(cancelForm(name))
		expect(linking.text).not.toContain('ABCD')

		await inObject(name, () => wa.last.close(515)) // restartRequired
		await vi.waitFor(() => expect(wa.sockets).toHaveLength(2))
		await inObject(name, () => wa.last.open())
		const paired = await readPage(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(paired).toMatchObject({ title: `${name}: Paired`, refreshes: false })
		expect(paired.text).toContain('+15550001111')
	})

	it('cancels a shown code and returns to the unpaired page', async () => {
		const name = 'ui-code-cancel'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		expect((await post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: PHONE })).status).toBe(303)
		expect((await post(`/ui/accounts/${name}/cancel`, cookie)).status).toBe(303)
		expect((await readPage(await ui(`/ui/accounts/${name}`, { cookie }))).title).toBe(`${name}: Not paired`)
	})

	it('refuses a pairing with different parameters while one is waiting', async () => {
		const name = 'ui-code-conflict'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: PHONE })
		const again = await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		expect(again.status).toBe(409)
		expect((await readPage(again)).error).toBe('a pairing attempt with different parameters is already in progress')
	})

	it('goes back to the account page when the phone has already accepted', async () => {
		const name = 'ui-code-linking'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: PHONE })
		await inObject(name, () => wa.last.accept(JID))
		const res = await post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: PHONE })
		expect(res.status).toBe(303)
	})

	it.each([
		['+972 50-123 4567', '972501234567', 'ui-norm-1'],
		['(972) 50.123.4567', '972501234567', 'ui-norm-2'],
		['  1 555 000 1111 ', '15550001111', 'ui-norm-3'],
	])('passes %s to the command, which strips the separators', async (typed, digits, name) => {
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		expect((await post(`/ui/accounts/${name}/start`, await signIn(), { method: 'code', phone: typed })).status).toBe(303)
		expect(wa.last.calls).toContain(`code:${digits}`)
	})

	it.each([['too short', '12345'], ['letters among the digits', '12a34567'], ['words', 'call me'], ['too long', '1234567890123456'], ['empty', '']])(
		're-renders the unpaired page with a plain message and the format for a number that is %s',
		async (_case, phone) => {
			const cookie = await signIn()
			const fresh = await readPage(await ui('/ui/accounts/ui-badphone', { cookie }))
			const res = await post('/ui/accounts/ui-badphone/start', cookie, { method: 'code', phone })
			expect(res.status).toBe(400)
			const page = await readPage(res)
			expect(page).toMatchObject({ title: fresh.title, forms: fresh.forms, refreshes: false })
			expect(page.error).toBe('That did not start a pairing: phone must be 7 to 15 digits with the country code.')
			expect(page.text).toContain('Digits with the country code and no leading zero, for example +972 50 123 4567.')
			expect(page.text).toContain(`value="${phone}"`)
		},
	)

	it.each([
		['a missing phone field', { method: 'code' }, 'phone is required'],
		['an unknown method', { method: 'sms' }, 'method must be &quot;qr&quot; or &quot;code&quot;'],
		['no method', {}, 'method must be &quot;qr&quot; or &quot;code&quot;'],
	])('re-renders the unpaired page for %s', async (_case, form, message) => {
		const res = await post('/ui/accounts/ui-badparams/start', await signIn(), form)
		expect(res.status).toBe(400)
		expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		const page = await readPage(res)
		expect(page.title).toBe('ui-badparams: Not paired')
		expect(page.error).toMatch(/^That did not start a pairing: /)
		expect(page.error).toContain(message)
	})

	it('shows the failure page when the status after a bad start cannot be read either', async () => {
		const failing = withAccount(async (name) =>
			name === 'auth.start' ? { ok: false, code: 'params', error: 'phone must be 7 to 15 digits with the country code' } : { ok: false, code: 'internal', error: 'internal error' },
		)
		const res = await ui('/ui/accounts/ui-badstatus/start', { method: 'POST', form: { method: 'code', phone: '1' }, cookie: await signIn() }, failing)
		expect(res.status).toBe(500)
		expect(await readPage(res)).toMatchObject({ title: 'That did not work', error: 'internal error' })
	})
})

describe('command failures render as pages', () => {
	it('answers 409 when the account is already paired', async () => {
		await seedPaired('ui-conflict', JID, PAIRED_AT)
		const res = await post('/ui/accounts/ui-conflict/start', await signIn(), { method: 'qr' })
		expect(res.status).toBe(409)
		const page = await readPage(res)
		expect(page).toMatchObject({ title: 'That did not work', error: 'already paired; run auth.logout first' })
		expect(page.forms).toEqual(['Sign out -> /ui/logout-session'])
		expect(page.text).toContain('href="/ui/accounts/ui-conflict"')
	})

	it('answers 502 when WhatsApp cannot be reached while pairing', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		await useFake('ui-upstream', wa)
		const res = await post('/ui/accounts/ui-upstream/start', await signIn(), { method: 'qr' })
		expect(res.status).toBe(502)
		expect((await readPage(res)).error).toContain('sw.js unavailable')
	})

	it('answers 500 without a stack or the cause when the object breaks', async () => {
		await seedAccount('ui-broken', (store, sql) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			sql.run('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const logged = vi.spyOn(realConsole, 'error').mockImplementation(() => {})
		const res = await post('/ui/accounts/ui-broken/connect', await signIn())
		logged.mockRestore()
		expect(res.status).toBe(500)
		const page = await readPage(res)
		expect(page.error).toBe('internal error')
		expect(page.text).not.toMatch(/SyntaxError|\bat \w+/)
	})
})

describe('paired account', () => {
	it('checks the connection', async () => {
		const wa = new FakeWhatsApp()
		await seedPaired('ui-connect', JID, PAIRED_AT)
		await useFake('ui-connect', wa, (socket) => later(() => socket.open()))
		const res = await post('/ui/accounts/ui-connect/connect', await signIn())
		expect(res.status).toBe(200)
		expect(await text(res)).toContain('WhatsApp accepted the stored session.')
	})

	it.each([
		['device', '15550001111:7@s.whatsapp.net', '+15550001111'],
		['agent', '15550001111_1:7@s.whatsapp.net', '+15550001111'],
		['lid', '123456789012345@lid', '+123456789012345'],
		['unparseable', 'nonsense', '+nonsense'],
	])('shows the linked number for the %s form of a JID', async (kind, jid, shown) => {
		const name = `ui-number-${kind}`
		await seedPaired(name, jid, PAIRED_AT)
		const page = await readPage(await ui(`/ui/accounts/${name}`, { cookie: await signIn() }))
		expect(page.text).toContain(`<h1 class="num">${shown}</h1>`)
	})

	it('shows the sync\'s health from what the account stored, and warns of failures and a spent budget', async () => {
		const next = Date.now() + 3_600_000
		await seedPaired('ui-health', JID, PAIRED_AT)
		await seedAccount('ui-health', (_store, sql) =>
			new SyncStateStore(sql).save({
				...INITIAL_SYNC_STATE,
				lastAttemptAt: PAIRED_AT,
				lastOutcome: 'failed',
				lastError: { code: 'timeout', message: 'no answer' },
				consecutiveFailures: 2,
				nextSyncAt: next,
				newestMessageAt: PAIRED_AT - 60_000,
				budgetDay: new Date().toISOString().slice(0, 10),
				budgetRows: 60_000,
			}),
		)
		const page = (await readPage(await ui('/ui/accounts/ui-health', { cookie: await signIn() }))).text
		expect(page).toContain('<h2>Sync</h2>')
		const minute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
		expect(page).toContain(`<p>Last sync: failed, ended ${minute(PAIRED_AT)}, error timeout.</p>`)
		expect(page).toContain(`<p>Next sync: ${minute(next)}, every 15 minutes.</p>`)
		expect(page).toContain('<p class="error">Consecutive failures: 2.</p>')
		expect(page).toMatch(/<div class="stat warn"><span class="k">Rows written today<\/span><span class="v">60,0\d\d<\/span><span class="s">of 70,000 \(86%\)<\/span>/) // opening the object may charge a few rows
		expect(page).toMatch(/<div class="stat"><span class="k">Database<\/span><span class="v">\d+ kB<\/span><span class="s">of 1 GB \(0%\)<\/span>/)
		expect(page).toContain(`<span class="k">Newest message</span><span class="v">${minute(PAIRED_AT - 60_000)}</span>`)
		expect(page).not.toContain('no answer')
	})

	it('reports a session WhatsApp did not accept', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('offline')
		await seedPaired('ui-refused', JID, PAIRED_AT)
		await useFake('ui-refused', wa)
		expect(await text(await post('/ui/accounts/ui-refused/connect', await signIn()))).toContain('did not accept the stored session')
	})

	it('has nothing to check on an unpaired account', async () => {
		expect(await text(await post('/ui/accounts/ui-nothing/connect', await signIn()))).toContain('not paired')
	})

	it('says an unlink was requested', async () => {
		const wa = new FakeWhatsApp()
		await seedPaired('ui-requested', JID, PAIRED_AT)
		await useFake('ui-requested', wa, (socket) => later(() => socket.open()))
		const res = await post('/ui/accounts/ui-requested/logout', await signIn())
		expect(res.status).toBe(200)
		expect(await text(res)).toContain('has not confirmed it yet')
		expect((await readPage(await ui('/ui/accounts/ui-requested', { cookie: await signIn() }))).title).toBe('ui-requested: Not paired')
	})

	it('keeps the device and says what to do when WhatsApp cannot be reached', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('offline')
		await seedPaired('ui-keep', JID, PAIRED_AT)
		await useFake('ui-keep', wa)
		const cookie = await signIn()
		const res = await post('/ui/accounts/ui-keep/logout', cookie)
		expect(res.status).toBe(502)
		expect((await readPage(res)).error).toContain('the device stays linked')
		expect((await readPage(await ui('/ui/accounts/ui-keep', { cookie }))).title).toBe('ui-keep: Paired')
	})

	it('deletes locally only when forced', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('offline')
		await seedPaired('ui-forced', JID, PAIRED_AT)
		await useFake('ui-forced', wa)
		const res = await post('/ui/accounts/ui-forced/logout', await signIn(), { force: 'on' })
		expect(res.status).toBe(200)
		expect(await text(res)).toContain('Deleted locally only')
	})

	it('says a device that was never linked was never linked', async () => {
		expect(await text(await post('/ui/accounts/ui-never/logout', await signIn()))).toContain('never linked')
	})
})

describe('revoked session', () => {
	it('offers to clear it, and clearing it reports the confirmation', async () => {
		await seedAccount('ui-revoked', (store) => store.saveState({ kind: 'revoked', reason: 'logged out from the phone', revokedAt: 1 }))
		const cookie = await signIn()
		const page = await readPage(await ui('/ui/accounts/ui-revoked', { cookie }))
		expect(page.title).toBe('ui-revoked: Session ended')
		expect(page.forms).toContain('Clear the session -> /ui/accounts/ui-revoked/logout')
		expect(page.text).toContain('logged out from the phone')
		expect(await text(await post('/ui/accounts/ui-revoked/logout', cookie))).toContain('WhatsApp closed the session')
		expect((await readPage(await ui('/ui/accounts/ui-revoked', { cookie }))).title).toBe('ui-revoked: Not paired')
	})
})

describe('escaping', () => {
	const XSS = '<script>alert(1)</script>'

	it('escapes an account name from the query', async () => {
		const res = await ui(`/ui/accounts?account=${encodeURIComponent(XSS)}`, { cookie: await signIn() })
		const page = await text(res)
		expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(page).not.toContain('<script')
	})

	it('escapes a revoke reason and a linked number that WhatsApp or storage supplied', async () => {
		await seedAccount('ui-xss-revoked', (store) => store.saveState({ kind: 'revoked', reason: XSS, revokedAt: 1 }))
		await seedPaired('ui-xss-paired', `${XSS}@s.whatsapp.net`, PAIRED_AT)
		const cookie = await signIn()
		for (const name of ['ui-xss-revoked', 'ui-xss-paired']) {
			const page = await text(await ui(`/ui/accounts/${name}`, { cookie }))
			expect(page, name).toContain('&lt;script&gt;')
			expect(page, name).not.toContain('<script')
		}
	})

	it('escapes the pairing error WhatsApp reported', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail(XSS)
		await useFake('ui-xss-error', wa)
		const page = await text(await post('/ui/accounts/ui-xss-error/start', await signIn(), { method: 'qr' }))
		expect(page).toContain('&lt;script&gt;')
		expect(page).not.toContain('<script')
	})

	it('escapes the phone number typed back into the form', async () => {
		const page = await text(await post('/ui/accounts/ui-xss-phone/start', await signIn(), { method: 'code', phone: `"><script>` }))
		expect(page).toContain('value="&quot;&gt;&lt;script&gt;"')
		expect(page).not.toContain('<script')
	})
})
