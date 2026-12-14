import type * as v from 'valibot'
import { describe, expect, it } from 'vitest'
import { ROUTES } from '../src/api/routes'
import type { ParamSource, Route } from '../src/api/routes'
import { commandNamed, isCommandName } from '../src/commands/registry'

type Entries = Record<string, { entries?: Entries; options?: { entries: Entries }[] }>

/** The parameter names a command's schema accepts, read from the schema itself: an object, or the branches of a variant. */
function schemaKeys(schema: v.GenericSchema): string[] {
	const { entries, options } = schema as unknown as { entries?: Entries; options?: { entries: Entries }[] }
	return [...new Set([...Object.keys(entries ?? {}), ...(options ?? []).flatMap((option) => Object.keys(option.entries))])]
}

const sourced = (route: Route, source: ParamSource): string[] =>
	Object.entries<ParamSource | undefined>(route.params).flatMap(([key, from]) => (from === source ? [key] : []))

const pathKeys = (route: Route): string[] => Array.from(route.path.matchAll(/:([a-z]+)/g), ([, key]) => key ?? '')

describe('the route table', () => {
	it('lists the four routes of this pull request', () => {
		expect(ROUTES.map(({ method, path, command }) => `${method} ${path} -> ${command}`)).toEqual([
			'GET /status -> auth.status',
			'POST /pairing -> auth.start',
			'DELETE /pairing -> auth.cancel',
			'DELETE /session -> auth.logout',
		])
	})

	it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))('%s names a command that exists', (_name, route) => {
		expect(isCommandName(route.command)).toBe(true)
	})

	it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))('%s sources only parameters its command accepts', (_name, route) => {
		const accepted = schemaKeys(commandNamed(route.command).params)
		for (const key of Object.keys(route.params)) expect(accepted, key).toContain(key)
	})

	it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))('%s declares its path parameters as path sources, and no others', (_name, route) => {
		expect(sourced(route, 'path').sort()).toEqual(pathKeys(route).sort())
	})

	it.each(ROUTES.map((route) => [`${route.method} ${route.path}`, route] as const))('%s uses only the closed set of query names, and a body only on POST', (_name, route) => {
		for (const key of sourced(route, 'query')) expect(['cursor', 'limit', 'kind', 'force'], key).toContain(key)
		expect(route.method === 'POST' ? [] : sourced(route, 'body')).toEqual([])
	})

	it('has one route per method and path, with plain paths', () => {
		expect(new Set(ROUTES.map(({ method, path }) => `${method} ${path}`)).size).toBe(ROUTES.length)
		for (const { path } of ROUTES) expect(path).toMatch(/^(\/(:[a-z]+|[a-z]+))+$/)
	})

	it('reads parameters out of the schema as the router test expects', () => {
		expect(schemaKeys(commandNamed('auth.start').params).sort()).toEqual(['method', 'phone'])
		expect(schemaKeys(commandNamed('auth.cancel').params)).toEqual([])
	})
})

describe('the Route type', () => {
	it('refuses, at compile time, what the table must never hold', () => {
		const routes: Route[] = [
			// @ts-expect-error a command that does not exist
			{ method: 'GET', path: '/x', command: 'auth.nope', params: {} },
			// @ts-expect-error a parameter the command's schema does not have
			{ method: 'GET', path: '/x', command: 'auth.status', params: { nope: 'body' } },
			// @ts-expect-error a parameter of another command
			{ method: 'GET', path: '/x', command: 'auth.status', params: { force: 'query' } },
			// @ts-expect-error a phone number is not a query parameter name
			{ method: 'POST', path: '/x', command: 'auth.start', params: { phone: 'query' } },
			// @ts-expect-error a source that does not exist
			{ method: 'POST', path: '/x', command: 'auth.start', params: { phone: 'header' } },
			// @ts-expect-error a path outside /v1/accounts/:account
			{ method: 'GET', path: 'status', command: 'auth.status', params: {} },
			{ method: 'DELETE', path: '/x', command: 'auth.logout', params: { force: 'query' } }, // the one that is allowed
		]
		expect(routes).toHaveLength(7)
	})
})
