import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

const call = (path: string, token?: string) =>
	exports.default.fetch(
		new Request(`https://example.test${path}`, token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } }),
	)

describe('gateway auth', () => {
	it('rejects a request without a token', async () => {
		const res = await call('/v1/version')
		expect(res.status).toBe(401)
		expect(await res.json()).toEqual({ error: 'unauthorized' })
	})

	it('rejects a wrong token', async () => {
		expect((await call('/v1/version', 'nope')).status).toBe(401)
	})

	it('serves /v1/version with the right token', async () => {
		const res = await call('/v1/version', 'test-token')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ name: 'wacli-claudeflare', baileys: '7.0.0-rc14' })
	})

	it('returns 404 JSON for unknown routes', async () => {
		const res = await call('/nope', 'test-token')
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual({ error: 'not found' })
	})
})
