import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import gateway from '../src/gateway'
import type { Account } from '../src/gateway'
import { fail, FakeWhatsApp } from './fake-whatsapp'
import type { FakeSocket } from './fake-whatsapp'
import { api } from './helpers'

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
		expect(await res.json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14' })
	})

	it('returns 404 JSON for unknown routes', async () => {
		const res = await api('/nope')
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual({ error: 'not found' })
	})
})

describe('gateway without a configured token', () => {
	it('refuses every request rather than accepting an empty token', async () => {
		const res = await gateway.fetch(new Request('https://example.test/v1/version', { headers: { Authorization: 'Bearer ' } }), { ...env, API_TOKEN: '' }, {} as ExecutionContext)
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual({ error: 'server misconfigured' })
	})
})

describe('/internal/handshake', () => {
	const useFake = (wa: FakeWhatsApp, onSocket: (socket: FakeSocket) => void = () => {}) =>
		runInDurableObject(env.ACCOUNT.getByName('default'), (account: Account) => {
			account.createSocket = async (auth, signal) => {
				const created = await wa.createSocket(auth, signal)
				if (created.ok) onSocket(wa.last)
				return created
			}
		})

	it('answers 200 with the version once WhatsApp offers a pairing ref', async () => {
		const wa = new FakeWhatsApp()
		await useFake(wa, (socket) => setTimeout(() => socket.offerQr('ref-1'), 0)) // the object's own timer: its I/O cannot be driven from the test's context
		const res = await api('/internal/handshake')
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ ok: true, waVersion: [2, 3000, 1] })
		expect(wa.last.closed).toBe(true)
	})

	it('answers 502 with the failing stage when the handshake fails', async () => {
		const wa = new FakeWhatsApp()
		wa.fetchVersion = fail('sw.js unavailable')
		await useFake(wa)
		const res = await api('/internal/handshake')
		expect(res.status).toBe(502)
		expect(await res.json()).toMatchObject({ ok: false, stage: 'version', error: 'sw.js unavailable' })
	})

	it('answers 401 without a token', async () => {
		expect((await api('/internal/handshake', { token: null })).status).toBe(401)
	})
})
