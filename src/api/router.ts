import * as v from 'valibot'
import { ACCOUNT_NAME } from '../account-name'
import type { CommandName, CommandResult } from '../commands/registry'
import { errorResponse } from '../http'
import { QUERY, ROUTES } from './routes'
import type { QueryName, Route, Source } from './routes'

/** Runs a command on an account. The gateway supplies the Durable Object call, so a test can supply anything. */
export type Execute = (account: string, name: CommandName, params: unknown) => Promise<CommandResult<CommandName>>

/** The most body a route that takes one is read for. The largest planned body is a text message: WhatsApp's limit is about 65,000 characters (the owner's figure, not checked), up to 4 bytes each in UTF-8, plus the JSON around it. */
export const MAX_BODY_BYTES = 4 * 65_536 + 1_024

interface Compiled {
	readonly route: Route
	readonly pattern: RegExp
	readonly pathKeys: readonly string[]
	readonly queryKeys: ReadonlySet<string>
	readonly bodyKeys: ReadonlySet<string>
}

const ACCOUNT_PATH = /^\/v1\/accounts\/([^/]+)(\/.*)?$/

const isQueryName = (key: string): key is QueryName => Object.hasOwn(QUERY, key)

const keysFrom = (route: Route, source: Source): Set<string> =>
	new Set(Object.entries(route.params).flatMap(([key, from]) => (from === source ? [key] : [])))

function compile(route: Route): Compiled {
	const pathKeys: string[] = []
	const source = route.path.replace(/:([a-z]+)/g, (_match, key: string) => {
		pathKeys.push(key)
		return '([^/]+)'
	})
	return { route, pattern: new RegExp(`^${source}$`), pathKeys, queryKeys: keysFrom(route, 'query'), bodyKeys: keysFrom(route, 'body') }
}

const rejected = (message: string): Response => errorResponse('params', message)

/** The body as text, or undefined once it passes `MAX_BODY_BYTES`. It counts the bytes it reads, so a missing or untrue Content-Length changes nothing. */
async function readBody(request: Request): Promise<string | undefined> {
	const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = request.body?.getReader()
	if (!reader) return ''
	const decoder = new TextDecoder()
	let text = ''
	let size = 0
	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		size += chunk.value.byteLength
		if (size > MAX_BODY_BYTES) {
			await reader.cancel()
			return undefined
		}
		text += decoder.decode(chunk.value, { stream: true })
	}
	return text + decoder.decode()
}

/** The raw parameters a route's declared sources supply, or the response that refuses the request. Query values are decoded here, so a command sees one type whether the value came from a URL or a body. */
async function gather(request: Request, url: URL, { pathKeys, queryKeys, bodyKeys }: Compiled, matched: RegExpExecArray): Promise<Record<string, unknown> | Response> {
	const raw: Record<string, unknown> = {}
	pathKeys.forEach((key, index) => (raw[key] = matched[index + 1]))

	for (const key of new Set(url.searchParams.keys())) {
		if (!isQueryName(key) || !queryKeys.has(key)) return rejected(`this route has no query parameter ${JSON.stringify(key)}`)
		const values = url.searchParams.getAll(key)
		if (values.length > 1) return rejected(`query parameter ${key} is repeated`)
		const decoded = v.safeParse(QUERY[key], values[0])
		if (!decoded.success) return rejected(decoded.issues.map((issue) => issue.message).join('; '))
		raw[key] = decoded.output
	}

	if (bodyKeys.size === 0) return request.body === null ? raw : rejected('this route takes no body') // refused unread
	const text = await readBody(request)
	if (text === undefined) return rejected(`the body is over ${MAX_BODY_BYTES} bytes`)
	if (text.trim() === '') return raw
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

/** Turns a route table into a handler. A route adds no logic: the router builds the raw parameters from the declared sources, and the command's schema validates them. A throw is the caller's to catch: the gateway does, for every API path. */
export function createRouter(routes: readonly Route[]) {
	const compiled = routes.map(compile)

	return async (request: Request, execute: Execute): Promise<Response> => {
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
		return result.ok ? Response.json(result.value) : errorResponse(result.code, result.error)
	}
}

export const apiRouter = createRouter(ROUTES)
