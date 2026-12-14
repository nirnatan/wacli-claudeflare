import { describe, expect, expectTypeOf, it } from 'vitest'
import { QUERY, ROUTES, route } from '../src/api/routes'
import type { PathKeys, QueryName, UrlName } from '../src/api/routes'

describe('the route table', () => {
	it('has one route per method and path, with plain paths', () => {
		expect(new Set(ROUTES.map(({ method, path }) => `${method} ${path}`)).size).toBe(ROUTES.length)
		for (const { path } of ROUTES) expect(path).toMatch(/^(\/(:[a-z]+|[a-z]+))+$/)
	})
})

describe('the route types', () => {
	it('name the path parameters of a path', () => {
		expectTypeOf<PathKeys<'/status'>>().toEqualTypeOf<never>()
		expectTypeOf<PathKeys<'/chats/:chat'>>().toEqualTypeOf<'chat'>()
		expectTypeOf<PathKeys<'/chats/:chat/messages'>>().toEqualTypeOf<'chat'>()
		expectTypeOf<PathKeys<'/chats/:chat/messages/:message'>>().toEqualTypeOf<'chat' | 'message'>()
		expectTypeOf<UrlName>().toEqualTypeOf<QueryName | 'chat' | 'message'>()
		expectTypeOf<QueryName>().toEqualTypeOf<'cursor' | 'limit' | 'kind' | 'force'>()
		expect(Object.keys(QUERY)).toEqual(['cursor', 'limit', 'kind', 'force'])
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
	})
})
