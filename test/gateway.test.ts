import { describe, expect, it } from 'vitest'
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
