import { exports } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureLogs } from './helpers'

// Through the Worker's own loopback, so headers and bodies cross the HTTP boundary as a client's do.
const send = (method: string, path: string, { headers, ...init }: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {}) =>
	exports.default.fetch(new Request(`https://example.test/v1/accounts/client${path}`, { method, ...init, headers: { Authorization: 'Bearer test-token', ...headers } }))

const emptyStream = () => ({ body: new ReadableStream({ start: (controller) => controller.close() }), duplex: 'half' }) as Omit<RequestInit, 'headers'>

describe('a route without body parameters, called the way a client calls it', () => {
	const shapes: [string, () => Parameters<typeof send>[2]][] = [
		['Content-Length: 0', () => ({ headers: { 'Content-Length': '0' } })],
		['an empty body', () => ({ body: '' })],
		['an empty chunked stream', emptyStream],
	]

	// An account that is not paired refuses a sync with `conflict`, which is the route reached; a body refusal would be `params`.
	it.each(shapes)('POST /sync reaches its command with %s', async (_what, init) => {
		const res = await send('POST', '/sync', init())
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual({ error: { code: 'conflict', message: expect.any(String) } })
	})

	it('GET /status answers 200 with Content-Length: 0', async () => {
		expect((await send('GET', '/status', { headers: { 'Content-Length': '0' } })).status).toBe(200)
	})

	it('POST /sync still refuses a body that has content', async () => {
		const res = await send('POST', '/sync', { body: '{"force":true}' })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: { code: 'params', message: 'this route takes no body' } })
	})
})

describe("a caller's mistake in a body", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('refuses a body nested 10,000 deep with params, and logs nothing at error level', async () => {
		const lines = captureLogs()
		const res = await send('POST', '/chats/find', { body: `{"name":${'['.repeat(10_000)}${']'.repeat(10_000)}}` })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: { code: 'params', message: expect.stringContaining('nests deeper') } })
		expect(lines.methods).not.toContain('error')
	})
})
