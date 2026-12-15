import { describe, expect, expectTypeOf, it } from 'vitest'
import { QUERY, ROUTES, route } from '../src/api/routes'
import type { PathKeys, QueryName, Route, UrlName } from '../src/api/routes'

type Row = Pick<Route, 'method' | 'path' | 'command' | 'params'>

const segments = (path: string) => path.split('/').slice(1)
const isParam = (segment: string) => segment.startsWith(':')

/** What route() cannot see: a path that repeats a parameter, and two rows of one method that can match one path, where the first would win silently. */
function faults(routes: readonly Row[]): string[] {
	const found: string[] = []
	routes.forEach(({ method, path }, index) => {
		const names = segments(path).filter(isParam)
		if (new Set(names).size !== names.length) found.push(`${method} ${path} repeats a path parameter`)
		for (const other of routes.slice(index + 1)) {
			const [mine, theirs] = [segments(path), segments(other.path)]
			const overlap = mine.length === theirs.length && mine.every((segment, at) => isParam(segment) || isParam(theirs[at] ?? '') || segment === theirs[at])
			if (method === other.method && overlap) found.push(`${method} ${path} and ${other.path} can match the same path`)
		}
	})
	return found
}

describe('the route table', () => {
	it('has plain paths, no repeated path parameter, and no two rows that can match one request', () => {
		for (const { path } of ROUTES) expect(path).toMatch(/^(\/(:[a-z]+|[a-z]+))+$/)
		expect(faults(ROUTES)).toEqual([])
	})

	it('would refuse each fault', () => {
		const row = (method: Route['method'], path: string): Row => ({ method, path, command: 'auth.status', params: {} })
		expect(
			faults([row('GET', '/chats/:chat/x/:chat'), row('GET', '/probe/:connect'), row('GET', '/probe/lookup'), row('POST', '/probe/lookup'), row('GET', '/a'), row('GET', '/a'), row('GET', '/a/b')]),
		).toEqual([
			'GET /chats/:chat/x/:chat repeats a path parameter',
			'GET /probe/:connect and /probe/lookup can match the same path',
			'GET /a and /a can match the same path',
		])
	})
})

describe('the route types', () => {
	it('name the path parameters of a path', () => {
		expectTypeOf<PathKeys<'/status'>>().toEqualTypeOf<never>()
		expectTypeOf<PathKeys<'/chats/:chat'>>().toEqualTypeOf<'chat'>()
		expectTypeOf<PathKeys<'/chats/:chat/messages'>>().toEqualTypeOf<'chat'>()
		expectTypeOf<PathKeys<'/chats/:chat/messages/:message'>>().toEqualTypeOf<'chat' | 'message'>()
		expectTypeOf<UrlName>().toEqualTypeOf<QueryName | 'chat' | 'message'>()
		expectTypeOf<QueryName>().toEqualTypeOf<'cursor' | 'limit' | 'kind' | 'force' | 'unread' | 'members' | 'incoming' | 'since' | 'after'>()
		expect(Object.keys(QUERY)).toEqual(['cursor', 'limit', 'kind', 'force', 'unread', 'members', 'incoming', 'since', 'after'])
	})

	it('refuse, at compile time, what the table must never hold', () => {
		const rows = [
			route({ method: 'DELETE', path: '/x', command: 'auth.logout', params: { force: 'query' } }), // the ones that are allowed
			route({ method: 'POST', path: '/x', command: 'auth.start', params: { method: 'body', phone: 'body' } }),
			route({ method: 'GET', path: '/x/:force', command: 'auth.logout', params: {} }), // a path parameter the command has, and a UrlName
			// @ts-expect-error a command that does not exist
			route({ method: 'GET', path: '/x', command: 'auth.nope', params: {} }),
			// @ts-expect-error a parameter the command's schema does not have
			route({ method: 'GET', path: '/x', command: 'auth.status', params: { nope: 'query' } }),
			// @ts-expect-error a body on a GET
			route({ method: 'GET', path: '/x', command: 'auth.logout', params: { force: 'body' } }),
			// @ts-expect-error a body on a DELETE
			route({ method: 'DELETE', path: '/x', command: 'auth.logout', params: { force: 'body' } }),
			// @ts-expect-error a parameter that is not a UrlName cannot come from a GET at all
			route({ method: 'GET', path: '/x', command: 'auth.start', params: { phone: 'body' } }),
			// @ts-expect-error a phone number is not a query parameter name
			route({ method: 'POST', path: '/x', command: 'auth.start', params: { phone: 'query' } }),
			// @ts-expect-error a phone number is not a path parameter name
			route({ method: 'GET', path: '/x/:phone', command: 'auth.start', params: {} }),
			// @ts-expect-error a path segment the command has no parameter for
			route({ method: 'GET', path: '/x/:chat', command: 'auth.status', params: {} }),
			// @ts-expect-error a path parameter is not also declared as a source
			route({ method: 'GET', path: '/x/:force', command: 'auth.logout', params: { force: 'query' } }),
			// @ts-expect-error a path is not a source
			route({ method: 'GET', path: '/x', command: 'auth.logout', params: { force: 'path' } }),
			// @ts-expect-error a source that does not exist
			route({ method: 'POST', path: '/x', command: 'auth.start', params: { phone: 'header' } }),
			// @ts-expect-error a method the router does not serve
			route({ method: 'PUT', path: '/x', command: 'auth.status', params: {} }),
			// @ts-expect-error a path outside /v1/accounts/:account
			route({ method: 'GET', path: 'status', command: 'auth.status', params: {} }),
		]
		expect(rows).toHaveLength(16)
		// @ts-expect-error a row that skips route() and every check above
		const plain: Route = { method: 'GET', path: '/x/:phone', command: 'auth.start', params: {} }
		expect(plain.path).toBe('/x/:phone')
	})
})
