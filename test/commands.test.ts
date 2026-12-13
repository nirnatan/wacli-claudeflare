import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const post = (path: string, body: string, token?: string | null) =>
	exports.default.fetch(
		new Request(`https://example.test${path}`, {
			method: 'POST',
			body,
			headers: token === null ? {} : { Authorization: `Bearer ${token ?? 'test-token'}` },
		}),
	)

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
		const res = await exports.default.fetch(
			new Request('https://example.test/v1/accounts/acct/commands/auth.status', { headers: { Authorization: 'Bearer test-token' } }),
		)
		expect(res.status).toBe(404)
	})

	it('returns 400 for malformed JSON and non-object bodies', async () => {
		expect((await post('/v1/accounts/acct/commands/auth.status', '{oops')).status).toBe(400)
		expect((await post('/v1/accounts/acct/commands/auth.status', '')).status).toBe(400)
		expect((await post('/v1/accounts/acct/commands/auth.status', '[]')).status).toBe(400)
	})

	it.each([
		{},
		{ method: 'sms' },
		{ method: 'code' },
		{ method: 'code', phone: '12345' },
		{ method: 'code', phone: '+972501234567' },
		{ method: 'code', phone: '1234567890123456' },
		{ method: 'code', phone: 972501234567 },
		{ method: 'code', phone: '97250abc4567' },
	])('returns 400 for auth.start body %j', async (body) => {
		const res = await command('auth.start', body)
		expect(res.status).toBe(400)
		expect(await res.json()).toHaveProperty('error')
	})

	it('returns 400 for a non-boolean connect', async () => {
		expect((await command('auth.status', { connect: 'yes' })).status).toBe(400)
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
			expect(await res.json()).toEqual({ state: { kind: 'unpaired' } })
		}
	})
})
