import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRouter, MAX_BODY_BYTES, MAX_DEPTH } from '../src/api/router'
import type { Execute } from '../src/api/router'
import { ROUTES } from '../src/api/routes'
import type { Route } from '../src/api/routes'
import type { CommandFailure } from '../src/commands/define'
import { commandEntries } from '../src/commands/registry'
import { HTTP_STATUS } from '../src/http'
import { failure } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

const unchecked = (row: Pick<Route, 'method' | 'path' | 'command' | 'params'>) => row as Route // test-only: no real command has a path parameter or every query name yet, so route() would refuse these

// Test-only: the real table has no route to pairing, cancelling or logging out (test/auth.test.ts), and these shapes still test the router: a body, a query, and a body-less DELETE.
const PROBES = [
	unchecked({ method: 'POST', path: '/pairing', command: 'auth.start', params: { method: 'body', phone: 'body' } }),
	unchecked({ method: 'DELETE', path: '/pairing', command: 'auth.cancel', params: {} }),
	unchecked({ method: 'DELETE', path: '/session', command: 'auth.logout', params: { force: 'query' } }),
	unchecked({ method: 'GET', path: '/probe/:connect', command: 'auth.status', params: {} }),
	unchecked({ method: 'GET', path: '/file/:message', command: 'media.get', params: {} }),
	unchecked({ method: 'GET', path: '/probe', command: 'auth.status', params: { cursor: 'query', limit: 'query', kind: 'query', force: 'query', unread: 'query', incoming: 'query', since: 'query' } }),
]

const ok = { ok: true, value: { cancelled: false, state: { kind: 'unpaired' } } } as const

function setup(execute: Execute = async () => ok, routes: readonly Route[] = [...ROUTES, ...PROBES]) {
	const run = vi.fn(execute)
	const handle = createRouter(routes)
	const call = (path: string, init: RequestInit = {}) => handle(new Request(`https://example.test/v1/accounts${path}`, init), run)
	return { run, call }
}

describe('what reaches the command', () => {
	it('sends the command of a route the account and only the declared parameters, and returns its result as it is', async () => {
		const { run, call } = setup()
		const res = await call('/acct/pairing', { method: 'POST', body: '{"method":"code","phone":"+972 50 123 4567"}' })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ cancelled: false, state: { kind: 'unpaired' } })
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.start', { method: 'code', phone: '+972 50 123 4567' })
	})

	it('takes a path parameter from the path, as the text it is', async () => {
		const { run, call } = setup()
		await call('/acct/probe/yes')
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.status', { connect: 'yes' })
	})

	it('sends nothing for a route without parameters', async () => {
		const { run, call } = setup()
		await call('/acct/status')
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'account.status', {})
	})

	it('treats a missing, empty or blank body as no parameters', async () => {
		const { run, call } = setup()
		for (const body of [undefined, '', '  \n']) await call('/acct/pairing', { method: 'POST', body })
		expect(run.mock.calls.map(([, , params]) => params)).toEqual([{}, {}, {}])
	})
})

describe('query values', () => {
	it.each([
		['force=true', { force: true }],
		['force=false', { force: false }],
		['limit=25', { limit: 25 }],
		['limit=0', { limit: 0 }],
		['cursor=a1b2_c3', { cursor: 'a1b2_c3' }],
		['kind=group', { kind: 'group' }],
		['kind=a%20b&limit=007', { kind: 'a b', limit: 7 }],
		['cursor=', { cursor: '' }],
		['unread=true', { unread: true }],
		['incoming=false', { incoming: false }],
		['since=2026-12-14T09:30:00.000Z', { since: '2026-12-14T09:30:00.000Z' }],
		['since=2026-12-14T09%3A30%3A00Z', { since: '2026-12-14T09:30:00Z' }],
	])('decodes %s before the command sees it', async (query, expected) => {
		const { run, call } = setup()
		expect((await call(`/acct/probe?${query}`)).status).toBe(200)
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.status', expected)
	})

	it.each([
		['force=1', 'force must be true or false'],
		['force=TRUE', 'force must be true or false'],
		['force=', 'force must be true or false'],
		['limit=abc', 'limit must be a whole number'],
		['limit=-1', 'limit must be a whole number'],
		['limit=1.5', 'limit must be a whole number'],
		['limit=', 'limit must be a whole number'],
		['limit=1234567', 'limit must be a whole number'],
		['unread=1', 'unread must be true or false'],
		['incoming=yes', 'incoming must be true or false'],
		['since=yesterday', 'since must be an ISO 8601 time in UTC ending in Z'],
		['since=2026-12-14T09:30:00%2B02:00', 'since must be an ISO 8601 time in UTC ending in Z'],
		['since=2026-12-14', 'since must be an ISO 8601 time in UTC ending in Z'],
	])('refuses %s with params, naming the rule, and never reaches the command', async (query, message) => {
		const { run, call } = setup()
		const res = await call(`/acct/probe?${query}`)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', message))
		expect(run).not.toHaveBeenCalled()
	})
})

describe('a parameter from the wrong source is refused, and never reaches the command', () => {
	it.each([
		['phone in the query string', '/acct/pairing?phone=972501234567', { method: 'POST' }],
		['method in the query string', '/acct/pairing?method=qr', { method: 'POST' }],
		['force in a body', '/acct/session', { method: 'DELETE', body: '{"force":true}' }],
		['connect in the query string of the status route', '/acct/status?connect=true', {}],
		['a name outside the closed set', '/acct/session?token=x', { method: 'DELETE' }],
		['a query name of another route', '/acct/status?limit=5', {}],
		['a key the body of the route does not take', '/acct/pairing', { method: 'POST', body: '{"method":"qr","force":true}' }],
		['a repeated query parameter', '/acct/session?force=true&force=false', { method: 'DELETE' }],
	] as const)('%s', async (what, path, init: RequestInit) => {
		const { run, call } = setup()
		const refused = await call(path, init)
		expect(refused.status, what).toBe(400)
		expect(await refused.json()).toEqual(failure('params'))
		expect(run).not.toHaveBeenCalled()
	})

	it.each([
		['a query name the route does not take', '/acct/session?a%20phrase%20someone%20typed=1', { method: 'DELETE' }, 'this route takes only the query parameters force'],
		['a query name on a route that takes none', '/acct/status?connect=true', {}, 'this route takes no query parameters'],
		['a body key the route does not take', '/acct/pairing', { method: 'POST', body: '{"method":"qr","15550001111@s.whatsapp.net":1}' }, 'this route takes only the body parameters method, phone'],
	] as const)('names the parameters the route takes, and nothing the caller sent, for %s', async (_what, path, init: RequestInit, message) => {
		const { call } = setup()
		const res = await call(path, init)
		expect(await res.json()).toEqual(failure('params', message))
	})
})

describe('bodies', () => {
	/** A body that counts how often it is read, and is never read ahead of the reader. */
	const counted = (chunk: Uint8Array, limit = Infinity) => {
		const reads = { count: 0, cancelled: false }
		const body = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					if (reads.count++ >= limit) controller.close()
					else controller.enqueue(chunk)
				},
				cancel() {
					reads.cancelled = true
				},
			},
			{ highWaterMark: 0 },
		)
		return { reads, init: { method: 'POST', body, duplex: 'half' } as RequestInit }
	}

	const nested = (depth: number) => `{"method":"code","phone":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`

	it('passes on a body nested exactly the bound deep', async () => {
		const { run, call } = setup()
		expect((await call('/acct/pairing', { method: 'POST', body: nested(MAX_DEPTH) })).status).toBe(200)
		expect(run).toHaveBeenCalledOnce()
	})

	it.each([MAX_DEPTH + 1, 10_000])('refuses a body nested %i deep, before the command', async (depth) => {
		const { run, call } = setup()
		const res = await call('/acct/pairing', { method: 'POST', body: nested(depth) })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', `the body nests deeper than ${MAX_DEPTH} levels`))
		expect(run).not.toHaveBeenCalled()
	})

	it('refuses a body that is not UTF-8, rather than read it with replacement characters', async () => {
		const { run, call } = setup()
		const body = new Uint8Array([...new TextEncoder().encode('{"method":"code","phone":"'), 0xff, 0x22, 0x7d])
		const res = await call('/acct/pairing', { method: 'POST', body })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'the body must be UTF-8'))
		expect(run).not.toHaveBeenCalled()
	})

	it('refuses, and does not throw, when the client goes away mid-upload', async () => {
		const { run, call } = setup()
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(new Error('connection reset'))
			},
		})
		const res = await call('/acct/pairing', { method: 'POST', body, duplex: 'half' } as RequestInit)
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'the body could not be read'))
		expect(run).not.toHaveBeenCalled()
	})

	it('releases the stream once the bound is passed', async () => {
		const { call } = setup()
		const { reads, init } = counted(new Uint8Array(64 * 1_024))
		await call('/acct/pairing', init)
		expect(reads.cancelled).toBe(true)
	})

	it('refuses any body on a route that takes none, after its first chunk', async () => {
		const { run, call } = setup()
		const { reads, init } = counted(new Uint8Array(1_024))
		const res = await call('/acct/session', { ...init, method: 'DELETE' })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', 'this route takes no body'))
		expect(reads.count).toBe(1)
		expect(run).not.toHaveBeenCalled()
	})

	it('refuses a body that is not a JSON object', async () => {
		const { run, call } = setup()
		for (const body of ['{oops', '[]', 'null', '"text"', '7']) {
			const res = await call('/acct/pairing', { method: 'POST', body })
			expect(res.status, body).toBe(400)
			expect(await res.json(), body).toEqual(failure('params', body === '{oops' ? 'body must be valid JSON' : 'body must be a JSON object'))
		}
		expect(run).not.toHaveBeenCalled()
	})

	const padded = (bytes: number) => `{"method":"qr"}${' '.repeat(bytes - 15)}`

	it('reads a body of exactly the bound', async () => {
		const { run, call } = setup()
		expect((await call('/acct/pairing', { method: 'POST', body: padded(MAX_BODY_BYTES) })).status).toBe(200)
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.start', { method: 'qr' })
	})

	it('refuses a body one byte over the bound', async () => {
		const { run, call } = setup()
		const res = await call('/acct/pairing', { method: 'POST', body: padded(MAX_BODY_BYTES + 1) })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', `the body is over ${MAX_BODY_BYTES} bytes`))
		expect(run).not.toHaveBeenCalled()
	})

	it('counts bytes, not characters', async () => {
		const { call } = setup()
		const euros = '€'.repeat(Math.ceil(MAX_BODY_BYTES / 3)) // fewer characters than the bound, more bytes
		expect(euros.length).toBeLessThan(MAX_BODY_BYTES)
		const res = await call('/acct/pairing', { method: 'POST', body: `{"method":"qr","phone":"${euros}"}` })
		expect(await res.json()).toEqual(failure('params', `the body is over ${MAX_BODY_BYTES} bytes`))
	})

	it('stops reading a body that never ends, whatever its Content-Length says', async () => {
		const { run, call } = setup()
		const { reads, init } = counted(new Uint8Array(64 * 1_024))
		const res = await call('/acct/pairing', { ...init, headers: { 'Content-Length': '12' } })
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual(failure('params', `the body is over ${MAX_BODY_BYTES} bytes`))
		expect(reads.count).toBeLessThanOrEqual(Math.ceil(MAX_BODY_BYTES / (64 * 1_024)) + 1)
		expect(run).not.toHaveBeenCalled()
	})

	it('reads a body that arrives in pieces, with a character split between two of them', async () => {
		const { run, call } = setup()
		const bytes = new TextEncoder().encode('{"method":"code","phone":"€"}')
		const cut = bytes.indexOf(0xe2) + 1 // inside the three bytes of the euro sign
		const pieces = [bytes.slice(0, cut), bytes.slice(cut)]
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				const piece = pieces.shift()
				if (piece) controller.enqueue(piece)
				else controller.close()
			},
		})
		expect((await call('/acct/pairing', { method: 'POST', body, duplex: 'half' } as RequestInit)).status).toBe(200)
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.start', { method: 'code', phone: '€' })
	})
})

describe('routes that do not exist', () => {
	it.each([
		['an unknown path', '/acct/nope'],
		['a trailing slash', '/acct/status/'],
		['an extra segment', '/acct/status/more'],
		['no path after the account', '/acct'],
		['no account', ''],
		['an empty account', '//status'],
		['the retired RPC route', '/acct/commands/auth.status'],
		['an account name the rule rejects: capitals', '/Upper/status'],
		['an account name the rule rejects: a phone number', '/972501234567/status'],
		['an account name the rule rejects: too long', `/${'a'.repeat(33)}/status`],
		['an account name the rule rejects: a leading hyphen', '/-lead/status'],
	])('answers %s with 404 in the error shape', async (_what, path) => {
		const { run, call } = setup()
		const res = await call(path)
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found'))
		expect(run).not.toHaveBeenCalled()
	})

	it('answers a path outside /v1/accounts with 404 too', async () => {
		const res = await createRouter(ROUTES)(new Request('https://example.test/v1/other/acct/status'), async () => ok)
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found'))
	})

	it('answers a known path with another method as 404, and names the methods it takes', async () => {
		const { run, call } = setup()
		const res = await call('/acct/pairing', { method: 'GET' })
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found', 'this route takes only POST, DELETE'))
		expect((await call('/acct/status', { method: 'DELETE' })).status).toBe(404)
		expect(run).not.toHaveBeenCalled()
	})
})

describe('errors', () => {
	const STATUS = { params: 400, forbidden: 403, not_found: 404, conflict: 409, budget: 429, internal: 500, upstream: 502, timeout: 504 } as const

	it.each(Object.entries(STATUS))('answers a %s failure with status %i in the one error shape', async (code, status) => {
		const { call } = setup(async () => ({ ok: false, code, error: 'why' }) as CommandFailure)
		const res = await call('/acct/status')
		expect(res.status).toBe(status)
		expect(await res.json()).toEqual({ error: { code, message: 'why' } })
	})

	it('pins the status of every code', () => {
		expect(HTTP_STATUS).toEqual({ ...STATUS, unauthorized: 401 })
	})
})

describe('a route whose command answers bytes', () => {
	const file = { kind: 'image', mime: 'image/png', name: 'a.png', sha256: null, body: new Uint8Array([1, 2, 3]) }

	it('answers the file the command returned as a download, and a failure as the one JSON error', async () => {
		const { call } = setup(async () => ({ ok: true, value: file }) as never)
		const res = await call('/acct/file/x')
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toBe('image/png')
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
		const gone = await setup(async () => ({ ok: false, code: 'not_found', error: 'WhatsApp no longer has this file' })).call('/acct/file/x')
		expect(gone.status).toBe(404)
		expect(gone.headers.get('content-type')).toMatch(/^application\/json/)
		expect(await gone.json()).toEqual(failure('not_found', 'WhatsApp no longer has this file'))
	})

	it('is the one command that does it, and the one the route table serves at that path', () => {
		expect(commandEntries.filter(([, command]) => command.answer === 'bytes').map(([name]) => name)).toEqual(['media.get'])
		expect(ROUTES.filter((route) => route.command === 'media.get').map((route) => `${route.method} ${route.path}`)).toEqual(['GET /messages/:message/media'])
	})
})
