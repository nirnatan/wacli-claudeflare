import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRouter } from '../src/api/router'
import type { Execute } from '../src/api/router'
import { ROUTES } from '../src/api/routes'
import type { Route } from '../src/api/routes'
import type { CommandFailure } from '../src/commands/define'
import { HTTP_STATUS } from '../src/http'
import { captureLogs } from './helpers'

afterEach(() => {
	vi.restoreAllMocks()
})

// A route that carries a path parameter, which no real route has yet: the status command stands in, with its `connect` taken from the path.
const WITH_PATH: Route[] = [...ROUTES, { method: 'GET', path: '/probe/:connect', command: 'auth.status', params: { connect: 'path' } }]

const ok = { ok: true, value: { state: { kind: 'unpaired' } } } as const

function setup(execute: Execute = async () => ok, routes: readonly Route[] = WITH_PATH) {
	const run = vi.fn(execute)
	const call = (path: string, init: RequestInit = {}) => createRouter(routes).handle(new Request(`https://example.test/v1/accounts${path}`, init), run)
	return { run, call }
}

const failure = (code: string, message: unknown = expect.any(String)) => ({ error: { code, message } })

describe('what reaches the command', () => {
	it('sends the command of a route the account and only the declared parameters, and returns its result as it is', async () => {
		const { run, call } = setup()
		const res = await call('/acct/pairing', { method: 'POST', body: '{"method":"code","phone":"+972 50 123 4567"}' })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ state: { kind: 'unpaired' } })
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.start', { method: 'code', phone: '+972 50 123 4567' })
	})

	it('takes a query parameter as the text it is, for the schema of the command to read', async () => {
		const { run, call } = setup()
		await call('/acct/session?force=true', { method: 'DELETE' })
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.logout', { force: 'true' })
	})

	it('takes a path parameter from the path', async () => {
		const { run, call } = setup()
		await call('/acct/probe/yes')
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.status', { connect: 'yes' })
	})

	it('sends nothing for a route without parameters', async () => {
		const { run, call } = setup()
		await call('/acct/status')
		expect(run).toHaveBeenCalledExactlyOnceWith('acct', 'auth.status', {})
	})

	it('treats an empty or blank body as no parameters', async () => {
		const { run, call } = setup()
		for (const body of ['', '  \n']) await call('/acct/pairing', { method: 'POST', body })
		expect(run.mock.calls.map(([, , params]) => params)).toEqual([{}, {}])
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

	it('refuses any body on a route that takes none', async () => {
		const { run, call } = setup()
		for (const [path, method] of [['/acct/pairing', 'DELETE'], ['/acct/session', 'DELETE']] as const) {
			const res = await call(path, { method, body: '{}' })
			expect(res.status, `${method} ${path}`).toBe(400)
			expect(await res.json()).toEqual(failure('params', 'this route takes no body'))
		}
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

	it('names the unknown query parameter', async () => {
		const { call } = setup()
		const res = await call('/acct/status?connect=true')
		expect(await res.json()).toEqual(failure('params', 'this route has no query parameter "connect"'))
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
		const res = await call(path, { method: 'POST', body: '{}' })
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found'))
		expect(run).not.toHaveBeenCalled()
	})

	it('answers a path outside /v1/accounts with 404 too', async () => {
		const res = await createRouter(ROUTES).handle(new Request('https://example.test/v1/other/acct/status'), async () => ok)
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found'))
	})

	it('answers a known path with another method as 404, and names the methods it takes', async () => {
		const { run, call } = setup()
		const res = await call('/acct/pairing', { method: 'GET' })
		expect(res.status).toBe(404)
		expect(await res.json()).toEqual(failure('not_found', 'this route does not take GET; it takes POST, DELETE'))
		expect((await call('/acct/status', { method: 'DELETE' })).status).toBe(404)
		expect(run).not.toHaveBeenCalled()
	})
})

describe('errors', () => {
	const STATUS = { params: 400, forbidden: 403, not_found: 404, conflict: 409, internal: 500, upstream: 502, timeout: 504 } as const

	it.each(Object.entries(STATUS))('answers a %s failure with status %i in the one error shape', async (code, status) => {
		const { call } = setup(async () => ({ ok: false, code, error: 'why' }) as CommandFailure)
		const res = await call('/acct/status')
		expect(res.status).toBe(status)
		expect(res.headers.get('Retry-After')).toBeNull()
		expect(await res.json()).toEqual({ error: { code, message: 'why' } })
	})

	it('answers a spent budget with 429 and says when to retry', async () => {
		const { call } = setup(async () => ({ ok: false, code: 'budget', error: 'the write budget of the day is spent', retryAfterSeconds: 3600 }))
		const res = await call('/acct/status')
		expect(res.status).toBe(429)
		expect(res.headers.get('Retry-After')).toBe('3600')
		expect(await res.json()).toEqual({ error: { code: 'budget', message: 'the write budget of the day is spent' } })
	})

	it('pins the status of every code', () => {
		expect(HTTP_STATUS).toEqual({ ...STATUS, unauthorized: 401, budget: 429 })
	})

	it('answers a call that throws with 500, hides the cause, and logs it as an error', async () => {
		const lines = captureLogs()
		const { call } = setup(async () => {
			throw new Error('stub lost for 972501234567')
		})
		const res = await call('/acct/status')
		expect(res.status).toBe(500)
		expect(await res.json()).toEqual(failure('internal', 'internal error'))
		expect(lines).toEqual([{ kind: 'api', outcome: 'error', error: { code: 'internal', message: 'stub lost for <digits>' } }])
		expect(lines.methods).toEqual(['error'])
	})
})
