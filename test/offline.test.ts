import { afterEach, expect, it, vi } from 'vitest'
import { api } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

it('refuses to build a socket the test did not fake, and makes no network call', async () => {
	const fetch = vi.spyOn(globalThis, 'fetch')
	const WebSocket = vi.spyOn(globalThis, 'WebSocket')
	const started = await api('/v1/accounts/unfaked/pairing', { method: 'POST', body: '{"method":"qr"}' })
	expect(started.status).toBe(502)
	expect(await started.json()).toEqual({ error: { code: 'upstream', message: 'tests must install a fake socket with useFake' } })
	expect(fetch).not.toHaveBeenCalled()
	expect(WebSocket).not.toHaveBeenCalled()
})
