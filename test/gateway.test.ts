import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import gateway from '../src/gateway'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import { api, captureLogs, later, useFake } from './helpers'

describe('gateway auth', () => {
	it('rejects a request without a token', async () => {
		const res = await api('/v1/version', { token: null })
		expect(res.status).toBe(401)
		expect(await res.json()).toEqual({ error: 'unauthorized' })
	})

	it('rejects a wrong token', async () => {
		expect((await api('/v1/version', { token: 'nope' })).status).toBe(401)
	})

	it('serves /v1/version with the right token', async () => {
		const res = await api('/v1/version')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14', mode: 'read-only' })
	})

	it('returns 404 JSON for unknown routes', async () => {
		const res = await api('/nope')
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual({ error: 'not found' })
	})
})

describe('gateway without a configured token', () => {
	it('refuses every request rather than accepting an empty token', async () => {
		const res = await gateway.fetch(new Request('https://example.test/v1/version', { headers: { Authorization: 'Bearer ' } }), { ...env, API_TOKEN: '' })
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual({ error: 'server misconfigured' })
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
		expect(await res.json()).toEqual({ ok: true, waVersion: [2, 3000, 1], ms: expect.any(Number), pairingKey: { ok: true, ms: expect.any(Number), capped: true } })
		expect(wa.last.closed).toBe(true)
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
		expect(lines.at(-1)).toEqual({ kind: 'pairingKey', account: 'default', outcome: 'error', error: { code: 'failed', message: 'refused code <code>' } })
		expect(lines.methods.at(-1)).toBe('error')
	})

	it('answers 401 without a token', async () => {
		expect((await api('/internal/handshake', { token: null })).status).toBe(401)
	})
})
