import { ACCOUNT_NAME } from '../account-name'
import type { CommandName, CommandResult } from '../commands/registry'
import { errorResponse } from '../http'
import { apiLine, log } from '../log'
import { describeError } from '../wa/errors'
import { ROUTES } from './routes'
import type { ParamSource, Route } from './routes'

/** Runs a command on an account. The gateway supplies the Durable Object call, so a test can supply anything. */
export type Execute = (account: string, name: CommandName, params: unknown) => Promise<CommandResult<CommandName>>

interface Compiled {
	readonly route: Route
	readonly pattern: RegExp
	readonly pathKeys: readonly string[]
	readonly queryKeys: ReadonlySet<string>
	readonly bodyKeys: ReadonlySet<string>
}

const ACCOUNT_PATH = /^\/v1\/accounts\/([^/]+)(\/.*)?$/

const keysFrom = (route: Route, source: ParamSource): Set<string> =>
	new Set(Object.entries<ParamSource | undefined>(route.params).flatMap(([key, from]) => (from === source ? [key] : [])))

function compile(route: Route): Compiled {
	const pathKeys: string[] = []
	const source = route.path.replace(/:([a-z]+)/g, (_match, key: string) => {
		pathKeys.push(key)
		return '([^/]+)'
	})
	return { route, pattern: new RegExp(`^${source}$`), pathKeys, queryKeys: keysFrom(route, 'query'), bodyKeys: keysFrom(route, 'body') }
}

const rejected = (message: string): Response => errorResponse('params', message)

/** The raw parameters a route's declared sources supply, or the response that refuses the request. Nothing outside those sources gets through. */
async function gather(request: Request, url: URL, { pathKeys, queryKeys, bodyKeys }: Compiled, matched: RegExpExecArray): Promise<Record<string, unknown> | Response> {
	const raw: Record<string, unknown> = {}
	pathKeys.forEach((key, index) => (raw[key] = matched[index + 1]))

	for (const key of new Set(url.searchParams.keys())) {
		if (!queryKeys.has(key)) return rejected(`this route has no query parameter ${JSON.stringify(key)}`)
		const values = url.searchParams.getAll(key)
		if (values.length > 1) return rejected(`query parameter ${key} is repeated`)
		raw[key] = values[0]
	}

	const text = await request.text()
	if (text.trim() === '') return raw
	if (bodyKeys.size === 0) return rejected('this route takes no body')
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		return rejected('body must be valid JSON')
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return rejected('body must be a JSON object')
	for (const [key, value] of Object.entries(body)) {
		if (!bodyKeys.has(key)) return rejected(`this route has no body parameter ${JSON.stringify(key)}`)
		raw[key] = value
	}
	return raw
}

/** Turns a route table into a handler. A route adds no logic: the router builds the raw parameters from the declared sources, and the command's schema validates them. */
export function createRouter(routes: readonly Route[]) {
	const compiled = routes.map(compile)

	async function dispatch(request: Request, execute: Execute): Promise<Response> {
		const url = new URL(request.url)
		const [, account = '', rest = ''] = ACCOUNT_PATH.exec(url.pathname) ?? []
		if (!ACCOUNT_NAME.test(account)) return errorResponse('not_found', 'there is no such route')
		const atPath = compiled.flatMap((entry) => {
			const matched = entry.pattern.exec(rest)
			return matched ? [{ entry, matched }] : []
		})
		if (atPath.length === 0) return errorResponse('not_found', 'there is no such route')
		const hit = atPath.find(({ entry }) => entry.route.method === request.method)
		if (!hit) return errorResponse('not_found', `this route does not take ${request.method}; it takes ${atPath.map(({ entry }) => entry.route.method).join(', ')}`)

		const raw = await gather(request, url, hit.entry, hit.matched)
		if (raw instanceof Response) return raw
		const result = await execute(account, hit.entry.route.command, raw)
		if (result.ok) return Response.json(result.value)
		return errorResponse(result.code, result.error, result.code === 'budget' ? { 'Retry-After': String(result.retryAfterSeconds) } : undefined)
	}

	return {
		/** Every response is the command's result or the one error shape, including when the call itself throws. */
		async handle(request: Request, execute: Execute): Promise<Response> {
			try {
				return await dispatch(request, execute)
			} catch (err) {
				log(apiLine(describeError(err)))
				return errorResponse('internal', 'internal error')
			}
		},
	}
}

export const apiRouter = createRouter(ROUTES)
