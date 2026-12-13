import { env } from 'cloudflare:workers'
import { initAuthCreds } from 'baileys'
import { afterEach, describe, expect, it, vi } from 'vitest'
import gateway from '../src/gateway'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import { api, seedAccount } from './helpers'
import { cookiePair, decodeQr, ORIGIN, inObject, later, post, signIn, ui, useFake } from './ui-helpers'

const JID = '15550001111:7@s.whatsapp.net'
const PHONE = '15550001111'
const text = async (res: Response) => res.text()

// the shape of a real WhatsApp QR: a ref, then three base64 keys, about 280 characters
const REAL_QR = `2@${'r'.repeat(140)},${'n'.repeat(43)}=,${'i'.repeat(43)}=,${'a'.repeat(43)}=`

const seedPaired = (name: string, jid = JID) =>
	seedAccount(name, (store) => {
		store.saveCreds({ ...initAuthCreds(), me: { id: jid }, account: { details: new Uint8Array([1]) } })
		store.saveState({ kind: 'paired', jid, pairedAt: Date.UTC(2026, 11, 13, 10, 30) })
	})

afterEach(() => {
	vi.useRealTimers()
})

describe('sign-in', () => {
	it('shows a form with one password field when signed out', async () => {
		const res = await ui('/ui')
		expect(res.status).toBe(200)
		expect(res.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		const page = await text(res)
		expect(page).toContain('<input type="password" name="token"')
		expect(page).not.toContain('http-equiv="refresh"')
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
		const page = await text(res)
		expect(page).toContain('That token was not accepted.')
		expect(page).not.toContain('nope')
	})

	it('signs out by clearing the cookie', async () => {
		const res = await post('/ui/logout-session', await signIn())
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui')
		expect(res.headers.get('Set-Cookie')).toBe('wacli_session=; HttpOnly; Secure; SameSite=Strict; Path=/ui; Max-Age=0')
	})

	it('fails closed when the API token is not configured', async () => {
		const res = await gateway.fetch(new Request(`${ORIGIN}/ui`), { ...env, API_TOKEN: '' })
		expect(res.status).toBe(500)
		expect(await res.text()).toContain('Server misconfigured')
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
		for (const path of ['/ui/accounts/csrf/start', '/ui/accounts/csrf/logout', '/ui/accounts/csrf/connect', '/ui/logout-session']) {
			expect((await ui(path, { method: 'POST', form: { method: 'qr' }, cookie, site: 'cross-site' })).status, path).toBe(403)
			expect((await ui(path, { method: 'POST', form: { method: 'qr' }, cookie, site: null, origin: 'https://evil.test' })).status, path).toBe(403)
		}
	})
})

describe('session cookie', () => {
	it('is required for every page and action', async () => {
		for (const path of ['/ui/accounts/default', '/ui/accounts?account=other']) expect((await ui(path)).status, path).toBe(401)
		for (const path of ['/ui/accounts/default/start', '/ui/accounts/default/logout', '/ui/accounts/default/connect']) {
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
		const res = await gateway.fetch(new Request(`${ORIGIN}/ui/accounts/default`, { headers: { Cookie: cookie } }), { ...env, API_TOKEN: 'rotated-token' })
		expect(res.status).toBe(401)
	})

	it('is not a credential for the API', async () => {
		const cookie = await signIn()
		const res = await gateway.fetch(new Request(`${ORIGIN}/v1/version`, { headers: { Cookie: cookie } }), env)
		expect(res.status).toBe(401)
	})
})

describe('routing', () => {
	it('answers 404 for unknown pages and methods without needing a session', async () => {
		for (const [method, path] of [['GET', '/ui/nope'], ['GET', '/ui/login'], ['PUT', '/ui/login'], ['DELETE', '/ui'], ['GET', '/ui/accounts/a/start'], ['POST', '/ui/accounts/a/other'], ['GET', '/ui/accounts/a/b/c']] as const) {
			expect((await ui(path, { method })).status, `${method} ${path}`).toBe(404)
		}
	})

	it('switches account through the validated name', async () => {
		const cookie = await signIn()
		const res = await ui('/ui/accounts?account=work-2', { cookie })
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe('/ui/accounts/work-2')
	})

	it.each(['/ui/accounts', '/ui/accounts?account=Upper', '/ui/accounts?account=a.b', '/ui/accounts/Upper', `/ui/accounts?account=${'a'.repeat(33)}`])('rejects the account name in %s with 400', async (path) => {
		const res = await ui(path, { cookie: await signIn() })
		expect(res.status).toBe(400)
		expect(await text(res)).toContain('Invalid account name')
	})

	it('rejects a bad account name on an action too', async () => {
		expect((await post('/ui/accounts/Bad/start', await signIn(), { method: 'qr' })).status).toBe(400)
	})

	it('leaves /v1 as it was', async () => {
		expect((await api('/v1/version', { token: null })).status).toBe(401)
		expect(await (await api('/v1/version')).json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14' })
		const unknown = await api('/uix', { token: null })
		expect(unknown.status).toBe(401)
		expect(unknown.headers.get('Content-Security-Policy')).toBeNull()
		expect(await (await api('/v1/accounts/ui-v1/commands/auth.status', { method: 'POST', body: '{}' })).json()).toEqual({ state: { kind: 'unpaired' } })
	})
})

describe('account page: unpaired', () => {
	it('offers both ways to pair, with no auto-refresh', async () => {
		const res = await ui('/ui/accounts/ui-fresh', { cookie: await signIn() })
		expect(res.status).toBe(200)
		const page = await text(res)
		expect(page).toContain('action="/ui/accounts/ui-fresh/start"')
		expect(page).toContain('name="phone"')
		expect(page).toContain('Show a QR code')
		expect(page).toContain('Get a pairing code')
		expect(page).toContain('you have the phone in hand')
		expect(page).toContain('you are on the phone itself')
		expect(page).not.toContain('http-equiv="refresh"')
	})
})

describe('QR pairing', () => {
	it('shows a QR that decodes to the one WhatsApp offered, refreshes itself, then links and pairs', async () => {
		const name = 'ui-qr'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr(REAL_QR)))
		const cookie = await signIn()

		const started = await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		expect(started.status).toBe(303)
		expect(started.headers.get('Location')).toBe(`/ui/accounts/${name}`)

		const waiting = await text(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(waiting).toContain('<meta http-equiv="refresh" content="3">')
		expect(waiting).toContain('Linked devices')
		expect(REAL_QR.length).toBeGreaterThan(270)
		expect(decodeQr(waiting)).toBe(REAL_QR)

		await inObject(name, () => wa.last.offerQr('rotated-ref'))
		expect(decodeQr(await text(await ui(`/ui/accounts/${name}`, { cookie })))).toBe('rotated-ref')

		await inObject(name, () => wa.last.accept(JID))
		const linking = await text(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(linking).toContain('The phone accepted')
		expect(linking).toContain('http-equiv="refresh"')
		expect(linking).not.toContain('<svg')

		await inObject(name, () => wa.last.close(515)) // restartRequired
		await vi.waitFor(() => expect(wa.sockets).toHaveLength(2))
		await inObject(name, () => wa.last.open())
		const paired = await text(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(paired).toContain('+15550001111')
		expect(paired).toContain('2026-')
		expect(paired).toContain('Check connection')
		expect(paired).toContain('Delete locally even if WhatsApp cannot be reached')
		expect(paired).not.toContain('http-equiv="refresh"')
	})
})

describe('QR pairing before WhatsApp offers a code', () => {
	it('says it is waiting and refreshes, and a logout cancels the pairing', async () => {
		const name = 'ui-qr-wait'
		await useFake(name, new FakeWhatsApp())
		const cookie = await signIn()
		const started = post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		await vi.waitFor(async () => expect(await text(await ui(`/ui/accounts/${name}`, { cookie }))).toContain('Waiting for WhatsApp to offer a QR code.'))
		expect(await text(await ui(`/ui/accounts/${name}`, { cookie }))).toContain('http-equiv="refresh"')
		expect(await text(await post(`/ui/accounts/${name}/logout`, cookie))).toContain('never linked')
		expect((await started).status).toBe(409)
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

		await vi.waitFor(async () => expect(await text(await ui(`/ui/accounts/${name}`, { cookie }))).toContain('being requested'))
		const requesting = await text(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(requesting).toContain('http-equiv="refresh"')
		expect(wa.last.calls).toContain('code:972501234567')

		await inObject(name, () => release('ABCD1234'))
		const res = await started
		expect(res.status).toBe(303)
		expect(res.headers.get('Location')).toBe(`/ui/accounts/${name}`)

		for (const tab of [1, 2]) {
			const page = await text(await ui(`/ui/accounts/${name}`, { cookie }))
			expect(page, `reload ${tab}`).toContain('ABCD 1234')
			expect(page).toContain('Link with phone number instead')
			expect(page).toContain('Linked devices')
			expect(page).toContain('http-equiv="refresh"')
		}

		await inObject(name, () => wa.last.accept(JID))
		const linking = await text(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(linking).toContain('The phone accepted')
		expect(linking).not.toContain('ABCD')

		await inObject(name, () => wa.last.close(515)) // restartRequired
		await vi.waitFor(() => expect(wa.sockets).toHaveLength(2))
		await inObject(name, () => wa.last.open())
		const paired = await text(await ui(`/ui/accounts/${name}`, { cookie }))
		expect(paired).toContain('+15550001111')
		expect(paired).not.toContain('http-equiv="refresh"')
	})

	it('refuses a pairing with different parameters while one is waiting', async () => {
		const name = 'ui-code-conflict'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		const cookie = await signIn()
		await post(`/ui/accounts/${name}/start`, cookie, { method: 'code', phone: PHONE })
		const again = await post(`/ui/accounts/${name}/start`, cookie, { method: 'qr' })
		expect(again.status).toBe(409)
		expect(await text(again)).toContain('a pairing attempt with different parameters is already in progress')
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
		['+972 50-123 4567', '972501234567'],
		['(972) 501234567', '972501234567'],
		['  1 555 000 1111 ', '15550001111'],
	])('normalizes %s to digits before the command sees it', async (typed, digits) => {
		const wa = new FakeWhatsApp()
		const name = `ui-norm-${typed.replace(/\D/g, '')}-${typed.length}`
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		expect((await post(`/ui/accounts/${name}/start`, await signIn(), { method: 'code', phone: typed })).status).toBe(303)
		expect(wa.last.calls).toContain(`code:${digits}`)
	})

	it.each([['too short', '12345'], ['letters', 'call me'], ['too long', '1234567890123456'], ['empty', '']])('re-renders the form with a plain message for a number that is %s', async (_case, phone) => {
		const res = await post('/ui/accounts/ui-badphone/start', await signIn(), { method: 'code', phone })
		expect(res.status).toBe(400)
		const page = await text(res)
		expect(page).toContain('That does not look like a phone number.')
		expect(page).toContain('country code and no leading zero')
		expect(page).toContain('inputmode="tel"')
		expect(page).toContain('autocomplete="off"')
		expect(page).toContain(`value="${phone}"`)
		expect(page).not.toContain('must be')
	})

	it('reports a missing phone field the same way', async () => {
		const res = await post('/ui/accounts/ui-badphone/start', await signIn(), { method: 'code' })
		expect(res.status).toBe(400)
		expect(await text(res)).toContain('That does not look like a phone number.')
	})
})

describe('command failures render as pages', () => {
	it('answers 400 with the schema message for a bad method', async () => {
		const cookie = await signIn()
		const bad = await post('/ui/accounts/ui-bad/start', cookie, { method: 'sms' })
		expect(bad.status).toBe(400)
		expect(bad.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		expect(await text(await post('/ui/accounts/ui-bad/start', cookie, { method: 'sms' }))).toContain('method must be')
		expect(await text(await post('/ui/accounts/ui-bad/start', cookie))).toContain('method must be')
	})

	it('answers 409 when the account is already paired', async () => {
		await seedPaired('ui-conflict')
		const res = await post('/ui/accounts/ui-conflict/start', await signIn(), { method: 'qr' })
		expect(res.status).toBe(409)
		const page = await text(res)
		expect(page).toContain('already paired; run auth.logout first')
		expect(page).toContain('Open the account page')
		expect(page).not.toContain('{"error"')
	})

	it('answers 502 when WhatsApp cannot be reached while pairing', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		await useFake('ui-upstream', wa)
		const res = await post('/ui/accounts/ui-upstream/start', await signIn(), { method: 'qr' })
		expect(res.status).toBe(502)
		expect(await text(res)).toContain('sw.js unavailable')
	})

	it('answers 500 without a stack or the cause when the object breaks', async () => {
		await seedAccount('ui-broken', (store, storage) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			storage.sql.exec('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
		const res = await post('/ui/accounts/ui-broken/connect', await signIn())
		logged.mockRestore()
		expect(res.status).toBe(500)
		const page = await text(res)
		expect(page).toContain('internal error')
		expect(page).not.toMatch(/SyntaxError|\bat \w+/)
	})
})

describe('paired account', () => {
	it('checks the connection', async () => {
		const wa = new FakeWhatsApp()
		await seedPaired('ui-connect')
		await useFake('ui-connect', wa, (socket) => later(() => socket.open()))
		const res = await post('/ui/accounts/ui-connect/connect', await signIn())
		expect(res.status).toBe(200)
		expect(await text(res)).toContain('WhatsApp accepted the stored session.')
	})

	it('reports a session WhatsApp did not accept', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('offline')
		await seedPaired('ui-refused')
		await useFake('ui-refused', wa)
		expect(await text(await post('/ui/accounts/ui-refused/connect', await signIn()))).toContain('did not accept the stored session')
	})

	it('has nothing to check on an unpaired account', async () => {
		expect(await text(await post('/ui/accounts/ui-nothing/connect', await signIn()))).toContain('not paired')
	})

	it('says an unlink was requested', async () => {
		const wa = new FakeWhatsApp()
		await seedPaired('ui-requested')
		await useFake('ui-requested', wa, (socket) => later(() => socket.open()))
		const res = await post('/ui/accounts/ui-requested/logout', await signIn())
		expect(res.status).toBe(200)
		expect(await text(res)).toContain('has not confirmed it yet')
		expect(await text(await ui('/ui/accounts/ui-requested', { cookie: await signIn() }))).toContain('Show a QR code')
	})

	it('keeps the device and says what to do when WhatsApp cannot be reached', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('offline')
		await seedPaired('ui-keep')
		await useFake('ui-keep', wa)
		const cookie = await signIn()
		const res = await post('/ui/accounts/ui-keep/logout', cookie)
		expect(res.status).toBe(502)
		expect(await text(res)).toContain('the device stays linked')
		expect(await text(await ui('/ui/accounts/ui-keep', { cookie }))).toContain('+15550001111')
	})

	it('deletes locally only when forced', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('offline')
		await seedPaired('ui-forced')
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
		const page = await text(await ui('/ui/accounts/ui-revoked', { cookie }))
		expect(page).toContain('WhatsApp ended this session: logged out from the phone')
		expect(page).toContain('Clear the session')
		expect(await text(await post('/ui/accounts/ui-revoked/logout', cookie))).toContain('WhatsApp closed the session')
		expect(await text(await ui('/ui/accounts/ui-revoked', { cookie }))).toContain('Show a QR code')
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
		await seedPaired('ui-xss-paired', `${XSS}@s.whatsapp.net`)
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
})

describe('cookiePair helper', () => {
	it('reads the name and value of a Set-Cookie header', () => {
		expect(cookiePair(new Response(null, { headers: { 'Set-Cookie': 'a=b; Path=/' } }))).toBe('a=b')
	})
})
