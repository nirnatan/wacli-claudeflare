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

	it.each(['/pairing', '/session'].flatMap((path) => shapes.map(([what, init]) => [path, what, init] as const)))('DELETE %s answers 200 with %s', async (path, _what, init) => {
		expect((await send('DELETE', path, init())).status).toBe(200)
	})

	it('GET /status answers 200 with Content-Length: 0', async () => {
		expect((await send('GET', '/status', { headers: { 'Content-Length': '0' } })).status).toBe(200)
	})

	it.each(['/pairing', '/session'])('DELETE %s still refuses a body that has content', async (path) => {
		const res = await send('DELETE', path, { body: '{"force":true}' })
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
		const res = await send('POST', '/pairing', { body: `{"method":"code","phone":${'['.repeat(10_000)}${']'.repeat(10_000)}}` })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: { code: 'params', message: expect.stringContaining('nests deeper') } })
		expect(lines.methods).not.toContain('error')
	})
})
