import { initAuthCreds } from 'baileys'
import { describe, expect, it, vi } from 'vitest'
import { FakeWhatsApp } from './fake-whatsapp'
import { api, captureLogs, later, seedAccount, useFake } from './helpers'

const post = (path: string, body?: string, token?: string | null) => api(path, { method: 'POST', body, token })

const command = (name: string, body: unknown, account = 'acct') =>
	post(`/v1/accounts/${account}/commands/${name}`, JSON.stringify(body))

describe('command route', () => {
	it('returns 401 without a token', async () => {
		const res = await post('/v1/accounts/acct/commands/auth.status', '{}', null)
		expect(res.status).toBe(401)
	})

	it('returns 404 for an unknown command, including inherited object names', async () => {
		for (const name of ['nope', 'toString', '__proto__']) {
			const res = await command(name, {})
			expect(res.status, name).toBe(404)
			expect(await res.json()).toEqual({ error: 'not found' })
		}
	})

	it.each(['Upper', '-lead', 'under_score', 'a'.repeat(33), 'dot.dot'])('returns 404 for the account name %s', async (account) => {
		expect((await command('auth.status', {}, account)).status).toBe(404)
	})

	it('returns 404 for a non-POST request', async () => {
		const res = await api('/v1/accounts/acct/commands/auth.status')
		expect(res.status).toBe(404)
	})

	it('returns 400 for malformed JSON and non-object bodies', async () => {
		for (const body of ['{oops', '[]', 'null', '"text"', '7']) {
			expect((await post('/v1/accounts/acct/commands/auth.status', body)).status, body).toBe(400)
		}
	})

	it('treats a missing or empty body as no parameters', async () => {
		const noBody = await post('/v1/accounts/acct/commands/auth.status')
		expect(noBody.status).toBe(200)
		expect(await noBody.json()).toEqual({ state: { kind: 'unpaired' } })
		expect((await post('/v1/accounts/acct/commands/auth.logout', '')).status).toBe(200)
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
	])('returns 400 for auth.start body %j', async (body) => {
		const res = await command('auth.start', body)
		expect(res.status).toBe(400)
		expect(await res.json()).toHaveProperty('error')
	})

	it('returns 400 with the schema message for a non-boolean connect', async () => {
		const res = await command('auth.status', { connect: 'yes' })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: 'connect must be a boolean' })
	})

	it('returns 400 for a non-boolean force', async () => {
		expect((await command('auth.logout', { force: 1 })).status).toBe(400)
	})

	it('names the phone rule when the phone is malformed', async () => {
		const res = await command('auth.start', { method: 'code', phone: '97250abc4567' })
		expect(await res.json()).toEqual({ error: 'phone must be 7 to 15 digits with the country code' })
	})

	it('accepts a phone number the way people write it and sends only the digits', async () => {
		const wa = new FakeWhatsApp()
		await useFake('acct-phone', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const res = await command('auth.start', { method: 'code', phone: '+972 (50) 123-45.67' }, 'acct-phone')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ method: 'code', code: 'ABCD1234' })
		expect(wa.last.calls).toContain('code:972501234567')
	})
})

describe('auth commands on a fresh account', () => {
	it('reports unpaired', async () => {
		const res = await command('auth.status', {}, 'fresh')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ state: { kind: 'unpaired' } })
	})

	it('does not connect or pair when asked to connect while unpaired', async () => {
		const res = await command('auth.status', { connect: true }, 'fresh')
		expect(await res.json()).toEqual({ state: { kind: 'unpaired' } })
	})

	it('logs out idempotently', async () => {
		for (let i = 0; i < 2; i++) {
			const res = await command('auth.logout', {}, 'fresh')
			expect(res.status).toBe(200)
			expect(await res.json()).toEqual({ state: { kind: 'unpaired' }, unlink: 'not_linked' })
		}
	})
})

const JID = '15550001111:7@s.whatsapp.net'
const linkedCreds = () => ({ ...initAuthCreds(), me: { id: JID }, account: { details: new Uint8Array([1]) } })

describe('auth commands on a paired account', () => {
	const seedPaired = (name: string) =>
		seedAccount(name, (store) => {
			store.saveCreds(linkedCreds())
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
		})

	it('refuses auth.start with 409 and leaves the pairing alone', async () => {
		await seedPaired('paired-start')
		const res = await command('auth.start', { method: 'qr' }, 'paired-start')
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual({ error: 'already paired; run auth.logout first' })
		expect(await (await command('auth.status', {}, 'paired-start')).json()).toEqual({ state: { kind: 'paired', jid: JID, pairedAt: 1 } })
	})

	it('answers 500 without leaking the cause when the stored creds are unreadable', async () => {
		await seedAccount('broken-creds', (store, storage) => {
			store.saveState({ kind: 'paired', jid: JID, pairedAt: 1 })
			storage.sql.exec('INSERT INTO auth_creds (id, creds, updated_at) VALUES (1, ?, 0)', 'not json')
		})
		const logged = captureLogs()
		const res = await command('auth.status', { connect: true }, 'broken-creds')
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual({ error: 'internal error' })
		expect(logged).toEqual([expect.objectContaining({ kind: 'command', outcome: 'error', error: { code: 'internal', message: expect.stringContaining('JSON') } })])
		vi.restoreAllMocks()
	})
})
