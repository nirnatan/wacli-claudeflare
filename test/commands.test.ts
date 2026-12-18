import { describe, expect, it, vi } from 'vitest'
import { FakeWhatsApp } from './fake-whatsapp'
import { asPages, captureLogs, failure, JID, later, seedAccount, seedPaired, useFake } from './helpers'
import { inObject } from './ui-helpers'

const status = (account = 'acct') => asPages(account, 'auth.status') // the pages' view; REST's GET /status is the agent's (test/account-status.test.ts)
// Pairing, cancelling and logging out are the pages' commands: no REST route reaches them (test/auth.test.ts).
const start = (body: unknown, account = 'acct') => asPages(account, 'auth.start', body)
const cancel = (account = 'acct') => asPages(account, 'auth.cancel')
const logout = (account = 'acct', params: unknown = {}) => asPages(account, 'auth.logout', params)

describe('auth.start', () => {
	it('refuses no parameters, in the schema\'s words', async () => {
		const res = await start({})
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

describe('the auth commands on a fresh account', () => {
	it('reports unpaired', async () => {
		const res = await status('fresh')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ state: { kind: 'unpaired' }, serviceMode: 'read-only', sync: expect.objectContaining({ lastOutcome: null, nextSyncAt: null, running: null }), apiKeys: [], pickableChats: [], pageAuth: { password: null, access: null } }) // the schedule rides along, and an account that is not paired has none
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

	it.each([true, false])('accepts force=%s', async (force) => {
		expect(await (await logout('fresh', { force })).json()).toEqual({ state: { kind: 'unpaired' }, unlink: 'not_linked' })
	})

	it.each(['true', 1, null])('refuses force=%j', async (force) => {
		const res = await logout('fresh', { force })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'force must be a boolean'))
	})
})

describe('the auth commands on a paired account', () => {
	it('refuses a pairing with 409 and leaves the pairing alone', async () => {
		await seedPaired('paired-start')
		const res = await start({ method: 'qr' }, 'paired-start')
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual(failure('conflict', 'already paired; run auth.logout first'))
		expect(await (await status('paired-start')).json()).toEqual({ state: { kind: 'paired', jid: JID, pairedAt: 1 }, serviceMode: 'read-only', sync: expect.objectContaining({ nextSyncAt: expect.any(Number) }), apiKeys: [], pickableChats: [], pageAuth: { password: null, access: null } })
	})

	it('cancels nothing and keeps the device', async () => {
		await seedPaired('paired-cancel')
		const res = await cancel('paired-cancel')
		expect(await res.json()).toEqual({ cancelled: false, state: { kind: 'paired', jid: JID, pairedAt: 1 } })
	})

	it('answers 500 without leaking the cause when the stored creds are unreadable', async () => {
		await seedAccount('broken-creds', (store, sql) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			sql.run('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const logged = captureLogs()
		const res = await logout('broken-creds')
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual(failure('internal', 'internal error'))
		expect(logged).toEqual([expect.objectContaining({ kind: 'command', name: 'auth.logout', outcome: 'error', error: { code: 'internal', message: expect.stringContaining('JSON') } })])
		vi.restoreAllMocks()
	})
})

describe('auth.cancel once the phone accepted', () => {
	it('refuses with 409, and the device keeps linking', async () => {
		const name = 'rest-linking'
		const wa = new FakeWhatsApp()
		await useFake(name, wa, (socket) => later(() => socket.offerQr('ref-1')))
		await start({ method: 'qr' }, name)
		await inObject(name, () => wa.last.accept(JID))

		const res = await cancel(name)
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual(failure('conflict', expect.stringContaining('already accepted')))
		expect(await (await status(name)).json()).toMatchObject({ state: { kind: 'pairing', jid: JID }, pairing: { stage: 'linking' } })
	})
})
