import * as v from 'valibot'
import { ACCOUNT_NAME } from '../account-name'
import { commandNamed } from '../commands/registry'
import type { CommandName, CommandResult } from '../commands/registry'
import { errorResponse } from '../http'
import { bytesResponse } from '../media/answer'
import type { MediaAnswer } from '../media/answer'
import { QUERY, ROUTES } from './routes'
import type { QueryName, Route, Source } from './routes'

export type Execute = (account: string, name: CommandName, params: unknown) => Promise<CommandResult<CommandName>>

export const MAX_BODY_BYTES = 4 * 65_536 + 1_024 // a text message of about 65,000 characters (the owner's figure), 4 bytes each, plus its JSON
export const MAX_DEPTH = 32 // serializing for the Durable Object call overflowed the stack between 2,048 and 4,096 levels

interface Compiled {
	readonly route: Route
	readonly answersBytes: boolean // the command's result is a file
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
	return { route, answersBytes: commandNamed(route.command).answer === 'bytes', pattern: new RegExp(`^${source}$`), pathKeys, queryKeys: keysFrom(route, 'query'), bodyKeys: keysFrom(route, 'body') }
}

const rejected = (message: string): Response => errorResponse('params', message)

/** The refusal of a name the route does not take. It names what the route takes and never what was sent, which can be a JID or a phrase. */
const takesOnly = (where: 'query' | 'body', keys: ReadonlySet<string>): Response =>
	rejected(keys.size === 0 ? `this route takes no ${where} parameters` : `this route takes only the ${where} parameters ${[...keys].join(', ')}`)

/** Why a body was not read. `tooLarge` is a status of its own on MCP (413); REST answers every refusal as `params`. */
export interface BodyRefusal {
	readonly refused: string
	readonly tooLarge: boolean
}

/** The one reader of a request body, for REST and MCP: it counts bytes as they arrive, so Content-Length is never trusted. */
export async function readBody(request: Request, limit: number): Promise<string | BodyRefusal> {
	const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = request.body?.getReader()
	if (!reader) return ''
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const chunk = await reader.read().catch(() => undefined) // the client went away mid-upload
		if (!chunk) return { refused: 'the body could not be read', tooLarge: false }
		if (chunk.done) break
		size += chunk.value.byteLength
		if (size > limit) {
			await reader.cancel()
			return { refused: limit === 0 ? 'this route takes no body' : `the body is over ${limit} bytes`, tooLarge: true }
		}
		chunks.push(chunk.value)
	}
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await new Blob(chunks).arrayBuffer())
	} catch {
		return { refused: 'the body must be UTF-8', tooLarge: false }
	}
}

/** Whether a parsed body nests deeper than `levels`, which a Durable Object call cannot serialize. */
export const tooDeep = (value: unknown, levels = MAX_DEPTH, depth = 1): boolean =>
	typeof value === 'object' && value !== null && (depth > levels || Object.values(value).some((child) => tooDeep(child, levels, depth + 1)))

async function gather(request: Request, url: URL, { pathKeys, queryKeys, bodyKeys }: Compiled, matched: RegExpExecArray): Promise<Record<string, unknown> | Response> {
	const raw: Record<string, unknown> = {}
	pathKeys.forEach((key, index) => (raw[key] = matched[index + 1]))

	for (const key of new Set(url.searchParams.keys())) {
		if (!isQueryName(key) || !queryKeys.has(key)) return takesOnly('query', queryKeys)
		const values = url.searchParams.getAll(key)
		if (values.length > 1) return rejected(`query parameter ${key} is repeated`)
		const decoded = v.safeParse(QUERY[key], values[0])
		if (!decoded.success) return rejected(decoded.issues.map((issue) => issue.message).join('; '))
		raw[key] = decoded.output
	}

	const text = await readBody(request, bodyKeys.size === 0 ? 0 : MAX_BODY_BYTES) // workerd gives a bodiless request an empty stream, not null
	if (typeof text !== 'string') return rejected(text.refused)
	if (text.trim() === '') return raw
	let body: unknown
	try {
		body = JSON.parse(text)
	} catch {
		return rejected('body must be valid JSON')
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return rejected('body must be a JSON object')
	if (tooDeep(body)) return rejected(`the body nests deeper than ${MAX_DEPTH} levels`)
	for (const [key, value] of Object.entries(body)) {
		if (!bodyKeys.has(key)) return takesOnly('body', bodyKeys)
		raw[key] = value
	}
	return raw
}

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
		if (!hit) return errorResponse('not_found', `this route takes only ${atPath.map(({ entry }) => entry.route.method).join(', ')}`)

		const raw = await gather(request, url, hit.entry, hit.matched)
		if (raw instanceof Response) return raw
		const result = await execute(account, hit.entry.route.command, raw)
		if (result.ok && hit.entry.answersBytes) return bytesResponse(result.value as MediaAnswer) // a REST caller never sets `viaMcp`, so a command that answers bytes answers a file
		return result.ok ? Response.json(result.value) : errorResponse(result.code, result.error, result.retryAfterSeconds)
	}
}

export const apiRouter = createRouter(ROUTES)
