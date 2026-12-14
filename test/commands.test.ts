import { describe, expect, it, vi } from 'vitest'
import { FakeWhatsApp } from './fake-whatsapp'
import { api, captureLogs, JID, later, seedAccount, seedPaired, useFake } from './helpers'
import { inObject } from './ui-helpers'

const status = (account = 'acct') => api(`/v1/accounts/${account}/status`)
const start = (body: unknown, account = 'acct') => api(`/v1/accounts/${account}/pairing`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
const cancel = (account = 'acct') => api(`/v1/accounts/${account}/pairing`, { method: 'DELETE' })
const logout = (account = 'acct', query = '') => api(`/v1/accounts/${account}/session${query}`, { method: 'DELETE' })

const failure = (code: string, message: unknown = expect.any(String)) => ({ error: { code, message } })

describe('auth.start over POST /pairing', () => {
	it('returns 401 without a token', async () => {
		expect((await api('/v1/accounts/acct/pairing', { method: 'POST', body: '{"method":"qr"}', token: null })).status).toBe(401)
	})

	it('returns 400 for malformed JSON and non-object bodies', async () => {
		for (const body of ['{oops', '[]', 'null', '"text"', '7']) {
			const res = await start(body)
			expect(res.status, body).toBe(400)
			expect(await res.json(), body).toEqual(failure('params'))
		}
	})

	it('treats an empty body as no parameters, which the schema refuses', async () => {
		const res = await start('')
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'method must be "qr" or "code"'))
	})

	it.each([
		{},
		{ method: 'sms' },
		{ method: 'code' },
		{ method: 'code', phone: '12345' },
		{ method: 'code', phone: '972+501234567' },
		{ method: 'code', phone: '12a34567' },
		{ method: 'code', phone: '1234567890123456' },
		{ method: 'code', phone: 972501234567 },
		{ method: 'code', phone: '97250abc4567' },
	])('returns 400 for the body %j', async (body) => {
		const res = await start(body)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params'))
	})

	it('names the phone rule when the phone is malformed', async () => {
		const res = await start({ method: 'code', phone: '97250abc4567' })
		expect(await res.json()).toEqual(failure('params', 'phone must be 7 to 15 digits with the country code'))
	})

	it('accepts a phone number the way people write it and sends only the digits', async () => {
		const wa = new FakeWhatsApp()
		await useFake('acct-phone', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const res = await start({ method: 'code', phone: '+972 (50) 123-45.67' }, 'acct-phone')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ method: 'code', code: 'ABCD1234' })
		expect(wa.last.calls).toContain('code:972501234567')
	})
})

describe('the auth routes on a fresh account', () => {
	it('reports unpaired', async () => {
		const res = await status('fresh')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ state: { kind: 'unpaired' } })
	})

	it('logs out idempotently', async () => {
		for (let i = 0; i < 2; i++) {
			const res = await logout('fresh')
			expect(res.status).toBe(200)
			expect(await res.json()).toEqual({ state: { kind: 'unpaired' }, unlink: 'not_linked' })
		}
	})

	it('cancels nothing, and says so', async () => {
		const res = await cancel('fresh')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ cancelled: false, state: { kind: 'unpaired' } })
	})

	it.each(['true', 'false'])('accepts force=%s as text', async (value) => {
		expect(await (await logout('fresh', `?force=${value}`)).json()).toEqual({ state: { kind: 'unpaired' }, unlink: 'not_linked' })
	})

	it.each(['1', 'yes', 'TRUE', ''])('refuses force=%j', async (value) => {
		const res = await logout('fresh', `?force=${value}`)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'force must be true or false'))
	})
})

describe('the auth routes on a paired account', () => {
	it('refuses a pairing with 409 and leaves the pairing alone', async () => {
		await seedPaired('paired-start')
		const res = await start({ method: 'qr' }, 'paired-start')
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual(failure('conflict', 'already paired; run auth.logout first'))
		expect(await (await status('paired-start')).json()).toEqual({ state: { kind: 'paired', jid: JID, pairedAt: 1 } })
	})

	it('cancels nothing and keeps the device', async () => {
		await seedPaired('paired-cancel')
		const res = await cancel('paired-cancel')
		expect(await res.json()).toEqual({ cancelled: false, state: { kind: 'paired', jid: JID, pairedAt: 1 } })
	})

	it('answers 500 without leaking the cause when the stored creds are unreadable', async () => {
		await seedAccount('broken-creds', (store, storage) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			storage.sql.exec('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const logged = captureLogs()
		const res = await logout('broken-creds')
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual(failure('internal', 'internal error'))
		expect(logged).toEqual([expect.objectContaining({ kind: 'command', name: 'auth.logout', outcome: 'error', error: { code: 'internal', message: expect.stringContaining('JSON') } })])
		vi.restoreAllMocks()
	})
})

describe('DELETE /pairing at each stage of a pairing', () => {
	it('cancels while WhatsApp has not offered a QR yet, and ends the waiting POST', async () => {
		const name = 'rest-requesting'
		const wa = new FakeWhatsApp()
		await useFake(name, wa)
		const started = start({ method: 'qr' }, name)
		await vi.waitFor(async () => expect(await (await status(name)).json()).toMatchObject({ pairing: { stage: 'requesting', method: 'qr' } }))

		const res = await cancel(name)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ cancelled: true, state: { kind: 'unpaired' } })
		expect((await started).status).toBe(409)
		expect(await (await status(name)).json()).toEqual({ state: { kind: 'unpaired' } })
		expect(wa.last.closed).toBe(true)
	})

	it('cancels with a QR shown', async () => {
		const name = 'rest-offered'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		expect(await (await start({ method: 'qr' }, name)).json()).toEqual({ method: 'qr', qr: 'ref-1' })

		expect(await (await cancel(name)).json()).toEqual({ cancelled: true, state: { kind: 'unpaired' } })
		expect(await (await status(name)).json()).toEqual({ state: { kind: 'unpaired' } })
		expect(wa.last.calls).not.toContain('logout')
	})

	it('refuses with 409 once the phone accepted, and the device links', async () => {
		const name = 'rest-linking'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		await start({ method: 'qr' }, name)
		await inObject(name, () => wa.last.accept(JID))

		const res = await cancel(name)
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual(failure('conflict', expect.stringContaining('already accepted')))
		expect(await (await status(name)).json()).toMatchObject({ state: { kind: 'pairing', jid: JID }, pairing: { stage: 'linking' } })

		await inObject(name, () => wa.last.close(515)) // restartRequired
		await vi.waitFor(() => expect(wa.sockets).toHaveLength(2))
		await inObject(name, () => wa.last.open())
		expect(await (await status(name)).json()).toMatchObject({ state: { kind: 'paired', jid: JID } })
	})
})
