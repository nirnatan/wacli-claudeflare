import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import gateway from '../src/gateway'
import { proto } from 'baileys'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import { api, captureLogs, later, useFake } from './helpers'
import { signIn } from './ui-helpers'

describe('gateway auth', () => {
	it('rejects a request without a token', async () => {
		const res = await api('/v1/version', { token: null })
		expect(res.status).toBe(401)
		expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } })
	})

	it('rejects a wrong token', async () => {
		expect((await api('/v1/version', { token: 'nope' })).status).toBe(401)
	})

	it('serves /v1/version with the right token', async () => {
		const res = await api('/v1/version')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', mode: 'read-only', auth: { mode: 'shared' }, pages: { mode: 'password' } })
	})

	it('rejects a wrong token on an API route, with the one error shape', async () => {
		const res = await api('/v1/accounts/acct/status', { token: 'nope' })
		expect(res.status).toBe(401)
		expect(await res.json()).toEqual({ error: { code: 'unauthorized', message: expect.any(String) } })
	})

	it('rejects the page session cookie, which is not an API credential', async () => {
		const cookie = await signIn()
		const res = await gateway.fetch(new Request('https://example.test/v1/accounts/acct/status', { headers: { Cookie: cookie } }), env)
		expect(res.status).toBe(401)
	})

	it('answers 401 before it says whether a route exists', async () => {
		for (const path of ['/v1/accounts/acct/nope', '/v1/accounts/acct/commands/auth.status', '/nope']) expect((await api(path, { token: null })).status, path).toBe(401)
	})

	it('sends a browser that opens the bare address to the sign-in page, with or without a token', async () => {
		for (const init of [{ token: null }, {}, { method: 'HEAD', token: null }]) {
			const res = await api('/', init)
			expect(res.status, JSON.stringify(init)).toBe(302)
			expect(res.headers.get('Location')).toBe('/ui')
		}
	})

	it('keeps every other method on the bare address behind the token', async () => {
		expect((await api('/', { method: 'POST', token: null })).status).toBe(401)
		const res = await api('/', { method: 'POST' })
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } })
	})

	it('serves the retired RPC route as an unknown route', async () => {
		const res = await api('/v1/accounts/acct/commands/auth.status', { method: 'POST', body: '{}' })
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } })
	})

	it('returns 404 JSON for unknown routes', async () => {
		const res = await api('/nope')
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } })
	})
})

describe('an error nothing expected', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	const reset = new Error('stub lost for 972501234567')
	const withStub = (stub: object): Env => ({ ...env, ACCOUNT: { getByName: () => stub } as unknown as Env['ACCOUNT'] })

	it.each([
		['a command call', '/v1/accounts/acct/status', { execute: () => Promise.reject(reset) }],
		['the handshake call', '/internal/handshake', { handshake: () => Promise.reject(reset) }],
	])('is a 500 in the one error shape, and an unexpected line at error level, when %s rejects', async (_what, path, stub) => {
		const lines = captureLogs()
		const res = await gateway.fetch(new Request(`https://example.test${path}`, { headers: { Authorization: 'Bearer test-token' } }), withStub(stub))
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual({ error: { code: 'internal', message: 'internal error' } })
		expect(lines).toEqual([{ kind: 'unexpected', surface: 'api', outcome: 'error', error: { code: 'internal', message: 'stub lost for <digits>' } }])
		expect(lines.methods).toEqual(['error'])
	})
})

describe('gateway without a configured token', () => {
	it('refuses every request rather than accepting an empty token', async () => {
		const res = await gateway.fetch(new Request('https://example.test/v1/version', { headers: { Authorization: 'Bearer ' } }), { ...env, API_TOKEN: '' })
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual({ error: { code: 'internal', message: 'server misconfigured' } })
	})
})

describe('/internal/handshake', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})


	it('answers 200 with the version once WhatsApp offers a pairing ref', async () => {
		const wa = new FakeWhatsApp()
		await useFake('default', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const res = await api('/internal/handshake')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			ok: true,
			waVersion: [2, 3000, 1],
			ms: expect.any(Number),
			pairingKey: { ok: true, ms: expect.any(Number), capped: true },
			protobufLongString: { ok: true }, // the account installs the buffer shim, so the probe passes in the pool as it does on the edge
		})
		expect(wa.last.closed).toBe(true)
	})

	it('reports the protobuf probe failing, and logs it at error, when the runtime cannot encode a long string', async () => {
		vi.spyOn(proto.WebMessageInfo, 'encode').mockImplementation(() => {
			throw new RangeError('The value of "length" is out of range')
		})
		const wa = new FakeWhatsApp()
		await useFake('default', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const lines = captureLogs()
		const res = await api('/internal/handshake')
		expect(res.status).toBe(200) // the probe is a report, not a gate
		expect(await res.json()).toMatchObject({ ok: true, protobufLongString: { ok: false, error: expect.stringContaining('out of range') } })
		expect(lines.at(-1)).toMatchObject({ kind: 'protobuf', account: 'default', outcome: 'error' })
	})

	it('answers 502 with the failing stage when the handshake fails', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		await useFake('default', wa)
		const res = await api('/internal/handshake')
		expect(res.status).toBe(502)
		expect(await res.json()).toMatchObject({ ok: false, stage: 'version', error: 'sw.js unavailable' })
	})

	it('answers 502 when the handshake succeeds and the pairing-key self-test fails', async () => {
		const wa = new FakeWhatsApp()
		await useFake('default', wa, (socket) => later(() => socket.offerQr('ref-1')))
		const runtime = Object.getPrototypeOf(crypto.subtle) as SubtleCrypto
		vi.spyOn(runtime, 'deriveBits').mockRejectedValueOnce(new Error('refused code ABCD1234'))
		const lines = captureLogs()
		const res = await api('/internal/handshake')
		expect(res.status).toBe(502)
		expect(await res.json()).toMatchObject({ ok: true, pairingKey: { ok: false, error: 'refused code ABCD1234' } })
		expect(lines.at(-2)).toEqual({ kind: 'pairingKey', account: 'default', outcome: 'error', error: { code: 'failed', message: 'refused code <code>' } })
		expect(lines.methods.at(-2)).toBe('error')
	})

	it('answers 401 without a token', async () => {
		expect((await api('/internal/handshake', { token: null })).status).toBe(401)
	})
})
