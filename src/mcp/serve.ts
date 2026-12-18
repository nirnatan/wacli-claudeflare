import { classifyInboundRequest, createMcpHandler, isJsonContentType, isSpecType, LATEST_PROTOCOL_VERSION, McpServer, originValidationResponse, preloadSchemas, ProtocolError, ProtocolErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server'
import type { CallToolResult, RequestId } from '@modelcontextprotocol/server'
import { MAX_BODY_BYTES, MAX_DEPTH, readBody, tooDeep } from '../api/router'
import type { CommandName, CommandResult } from '../commands/registry'
import { runCommand } from '../commands/run'
import { log, unexpectedLine } from '../log'
import { AGENT_SCOPES } from '../scopes'
import type { Caller, Scope } from '../scopes'
import { describeError } from '../wa/errors'
import type { MediaInline } from '../media/answer'
import { SERVER_INSTRUCTIONS } from './instructions'
import { mediaResult } from './media'
import { allTools, toolsFor } from './tools'

/** A command's refusal as the model reads it: the service's own words and code, and for `budget` when to retry. Never anything the caller sent. */
const failure = (error: { code: string; message: string; retryAfterSeconds?: number }): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text: JSON.stringify({ error }) }],
})

type Run = (command: CommandName, params: unknown, viaMcp?: true) => Promise<CommandResult<CommandName>>

/** A tool call's result, or `undefined` for a tool the caller's scopes do not list. One function for both paths, so the SDK's answer and the endpoint's are the same. */
async function callTool(run: Run, scopes: readonly Scope[], name: string, args: unknown): Promise<CallToolResult | undefined> {
	const tool = toolsFor(scopes).find((candidate) => candidate.definition.name === name)
	if (!tool) return undefined
	try {
		const result = await run(tool.command, args ?? {}, true)
		if (!result.ok) return failure({ code: result.code, message: result.error, ...(result.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.retryAfterSeconds }) })
		if (tool.answer === 'bytes') return mediaResult(result.value as MediaInline) // the one result that is a file and not JSON: `viaMcp` made the command answer an inline image
		return { content: [{ type: 'text', text: JSON.stringify(result.value) }] }
	} catch (err) {
		log(unexpectedLine('mcp', describeError(err))) // a call into the account that threw: the caller sees only that
		return failure({ code: 'internal', message: 'internal error' })
	}
}

const NO_SUCH_TOOL = 'there is no such tool' // the name is the caller's, so it is not quoted

export function buildServer(run: Run, scopes: readonly Scope[]): McpServer {
	const mcp = new McpServer({ name: 'wacli-claudeflare', version: '1' }, { capabilities: { tools: { listChanged: false } }, instructions: SERVER_INSTRUCTIONS })
	const { server } = mcp // the tools are not registered one by one: each is a command, so its schema and its refusals are the command's own, and the SDK's own validation would answer in other words
	server.setRequestHandler('tools/list', () => ({ tools: toolsFor(scopes).map((tool) => tool.definition) }))
	server.setRequestHandler('tools/call', async (request): Promise<CallToolResult> => {
		const result = await callTool(run, scopes, request.params.name, request.params.arguments)
		if (!result) throw new ProtocolError(ProtocolErrorCode.InvalidParams, NO_SUCH_TOOL)
		return result
	})
	return mcp
}

const ENVELOPE_LEVELS = 2 // the message and its params around `arguments`, so an argument nests as deep as a REST body may

/** A refusal before the SDK sees the request, in JSON-RPC's shape. Its words are the service's and quote nothing sent. */
const refusal = (status: number, code: number, message: string): Response => Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status })

/** The body, read once and bounded, as the SDK will be handed it; or the refusal of a body no call may carry. */
async function parsedBody(request: Request): Promise<unknown> {
	const text = await readBody(request, MAX_BODY_BYTES)
	if (typeof text !== 'string') return text.tooLarge ? refusal(413, -32000, text.refused) : refusal(400, -32700, `Parse error: ${text.refused}`)
	let message: unknown
	try {
		message = JSON.parse(text)
	} catch {
		return refusal(400, -32700, 'Parse error: Invalid JSON')
	}
	if (Array.isArray(message)) return refusal(400, -32600, 'Invalid Request: a batch is not accepted; send one message per request') // one request is one call: a batch of 100 would run 100 commands on one request's CPU
	if (tooDeep(message, MAX_DEPTH + ENVELOPE_LEVELS)) return refusal(400, -32602, `Invalid params: the request nests deeper than ${MAX_DEPTH + ENVELOPE_LEVELS} levels`)
	return message
}

const ERROR_NAME = /^[A-Za-z]{1,40}$/

/**
 * The SDK's handler for one request, given its body already parsed. A failure inside the SDK becomes its 500 (`-32603`, "Internal server error")
 * and one `unexpected` line naming only the error's class: the SDK's own messages quote header values the caller sent.
 */
export async function handleMcp(factory: () => McpServer, request: Request, body: unknown): Promise<Response> {
	let failed = 'Error'
	const onerror = (error: Error) => {
		failed = ERROR_NAME.test(error.name) ? error.name : 'Error' // the SDK reports before it answers 500, so this is the failure's class
	}
	const response = await createMcpHandler(factory, { legacy: 'stateless', maxSubscriptions: 0, onerror }).fetch(request, { parsedBody: body })
	if (response.status >= 500) log(unexpectedLine('mcp', `the MCP handler failed with ${failed}`)) // the hook also hears refusals (406, 415), which are the caller's and get no line
	return response
}

/** What the SDK is handed: a request the endpoint does not answer itself, with its body parsed (or `undefined` when it has none to read). */
export type Sdk = (request: Request, run: Run, scopes: readonly Scope[], body: unknown) => Promise<Response>

/** The SDK's answer: the endpoint's whole protocol before it answered requests itself, and still every refusal. */
export const viaSdk: Sdk = (request, run, scopes, body) => handleMcp(() => buildServer(run, scopes), request, body)

// Why the endpoint answers most requests itself: on Cloudflare's edge the first requests through the SDK in an isolate took 12 and 13 ms of CPU against
// the Free plan's 10 ms, spent on the SDK's first use of its protocol, transport and zod schemas (measured, `scripts/mcp-first-call.mjs`), which cannot
// run at module scope: workerd refuses the SDK's timers and random values there, and its async path never settles. So the requests the official clients
// send are answered from precomputed text, after the SDK's own classification (`classifyInboundRequest`, `isSpecType`) has accepted them, and everything
// else (every refusal, every method not served here) still goes to the SDK. `test/mcp/parity.test.ts` holds the two answers equal.

const MODERN = '2026-07-28'
const SERVER_INFO = { name: 'wacli-claudeflare', version: '1' }
const CAPABILITIES = { tools: { listChanged: false } }
const MODERN_TAIL = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } }
const CACHE_HINT = { ttlMs: 0, cacheScope: 'private' }

/** A request the endpoint answers without the SDK. */
type Served =
	| { era: 'modern' | 'legacy'; id: RequestId; method: 'tools/list' }
	| { era: 'modern'; id: RequestId; method: 'server/discover' }
	| { era: 'legacy'; id: RequestId; method: 'ping' }
	| { era: 'modern' | 'legacy'; id: RequestId; method: 'tools/call'; name: string; args: unknown }
	| { era: 'legacy'; id: RequestId; method: 'initialize'; version: string }
	| { era: 'legacy'; method: 'notification' }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const isEncoded = (name: string): boolean => name.startsWith('=?base64?') && name.endsWith('?=') // the SDK decodes an Mcp-Name in this form before it compares it with the body's

/** Whether a 2025 request passes what the SDK's 2025 transport checks before its server sees it: the Accept header, and the version header after the handshake. */
function legacyTransportAccepts(request: Request, initialize: boolean): boolean {
	const accept = request.headers.get('accept') ?? ''
	if (!accept.includes('application/json') || !accept.includes('text/event-stream')) return false
	const version = request.headers.get('mcp-protocol-version')
	return initialize || version === null || SUPPORTED_PROTOCOL_VERSIONS.includes(version)
}

/** The request as the endpoint serves it, or `undefined` when the SDK must answer: anything it would refuse, or a method not served here. */
function servedRequest(request: Request, body: unknown): Served | undefined {
	const headers = { protocolVersionHeader: request.headers.get('mcp-protocol-version') ?? undefined, mcpMethodHeader: request.headers.get('mcp-method') ?? undefined }
	const route = classifyInboundRequest({ httpMethod: 'POST', ...headers, mcpNameHeader: request.headers.get('mcp-name') ?? undefined, body })
	if (route.kind === 'modern') {
		if (route.messageKind !== 'request' || route.classification.revision !== MODERN || headers.protocolVersionHeader !== MODERN || headers.mcpMethodHeader !== route.message.method) return undefined
		const { message } = route
		if (message.method === 'tools/list' && isSpecType.ListToolsRequest(message)) return { era: 'modern', id: message.id, method: 'tools/list' }
		if (message.method === 'server/discover' && isSpecType.DiscoverRequest(message)) return { era: 'modern', id: message.id, method: 'server/discover' }
		if (message.method === 'tools/call' && isSpecType.CallToolRequest(message) && request.headers.get('mcp-name') === message.params.name && !isEncoded(message.params.name)) return { era: 'modern', id: message.id, method: 'tools/call', name: message.params.name, args: message.params.arguments }
		return undefined
	}
	if (route.kind !== 'legacy' || !isObject(body)) return undefined
	if (route.reason === 'notification') return legacyTransportAccepts(request, false) ? { era: 'legacy', method: 'notification' } : undefined
	if (route.reason === 'initialize') return legacyTransportAccepts(request, true) && isSpecType.JSONRPCRequest(body) && isSpecType.InitializeRequest(body) ? { era: 'legacy', id: body.id, method: 'initialize', version: body.params.protocolVersion } : undefined
	if (route.reason !== 'no-claim' || !isSpecType.JSONRPCRequest(body) || !legacyTransportAccepts(request, false)) return undefined
	if (isSpecType.ListToolsRequest(body)) return { era: 'legacy', id: body.id, method: 'tools/list' }
	if (isSpecType.PingRequest(body)) return { era: 'legacy', id: body.id, method: 'ping' }
	if (isSpecType.CallToolRequest(body)) return { era: 'legacy', id: body.id, method: 'tools/call', name: body.params.name, args: body.params.arguments }
	return undefined
}

/** The JSON text of a result as each era carries it; the tool list's for each set of scopes is made once. */
const resultText = {
	discover: JSON.stringify({ supportedVersions: [MODERN], capabilities: CAPABILITIES, instructions: SERVER_INSTRUCTIONS, ...MODERN_TAIL, ...CACHE_HINT }),
	initialize: (version: string) => JSON.stringify({ protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(version) ? version : LATEST_PROTOCOL_VERSION, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: SERVER_INSTRUCTIONS }),
	call: (era: 'modern' | 'legacy', result: CallToolResult) => JSON.stringify(era === 'modern' ? { ...result, ...MODERN_TAIL } : result),
}

const toolLists = new Map<string, { modern: string; legacy: string }>()

function toolListText(scopes: readonly Scope[], era: 'modern' | 'legacy'): string {
	const key = scopes.join()
	let texts = toolLists.get(key)
	if (!texts) {
		const tools = toolsFor(scopes).map((tool) => tool.definition)
		texts = { modern: JSON.stringify({ tools, ...MODERN_TAIL, ...CACHE_HINT }), legacy: JSON.stringify({ tools }) }
		toolLists.set(key, texts)
	}
	return texts[era]
}

const SSE_HEADERS = { 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' }

/** One JSON-RPC message as the SDK sends it in each era: one JSON object for 2026, an event stream of one message for 2025. */
function reply(era: 'modern' | 'legacy', message: string): Response {
	return era === 'modern' ? new Response(message, { headers: { 'content-type': 'application/json' } }) : new Response(`event: message\ndata: ${message}\n\n`, { headers: SSE_HEADERS })
}

const resultMessage = (id: RequestId, result: string): string => `{"result":${result},"jsonrpc":"2.0","id":${JSON.stringify(id)}}`

async function answer(served: Served, run: Run, scopes: readonly Scope[]): Promise<Response> {
	if (served.method === 'notification') return new Response(null, { status: 202 })
	const { era, id } = served
	switch (served.method) {
		case 'tools/list':
			return reply(era, resultMessage(id, toolListText(scopes, era)))
		case 'server/discover':
			return reply(era, resultMessage(id, resultText.discover))
		case 'initialize':
			return reply(era, resultMessage(id, resultText.initialize(served.version)))
		case 'ping':
			return reply(era, resultMessage(id, '{}'))
		case 'tools/call': {
			const result = await callTool(run, scopes, served.name, served.args)
			if (!result) return reply(era, JSON.stringify({ jsonrpc: '2.0', id, error: { code: ProtocolErrorCode.InvalidParams, message: NO_SUCH_TOOL } }))
			return reply(era, resultMessage(id, resultText.call(era, result)))
		}
	}
}

/** What the SDK answers every request that is not a POST: there is no stream to open and no session to end. */
const methodNotAllowed = (): Response => Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { status: 405, headers: { Allow: 'POST' } })

/** One MCP request for one account, from `caller`. The gateway has checked the bearer and the account name. */
export async function serveMcp(request: Request, env: Env, account: string, caller: Caller, sdk: Sdk = viaSdk): Promise<Response> {
	const { scopes } = caller
	const refused = originValidationResponse(request, [new URL(request.url).hostname]) // a request from a web page, in the browser of whoever holds the token, is not a client
	if (refused) return refused
	const run: Run = (command, params, viaMcp) => runCommand(env, account, command, params, viaMcp ? { ...caller, viaMcp: true } : caller)
	if (request.method !== 'POST') return methodNotAllowed()
	if (!isJsonContentType(request.headers.get('content-type'))) return sdk(request, run, scopes, undefined) // the SDK answers 415, and reads no body
	const body = await parsedBody(request)
	if (body instanceof Response) return body
	const served = servedRequest(request, body)
	return served ? answer(served, run, scopes) : sdk(request, run, scopes, body)
}

// Module evaluation is not billed to a request, so what the first served request would otherwise compile and build runs here: the SDK's schemas,
// the tool list, the classification of a request of each era, and the list's text for the agent's scopes.
preloadSchemas()
allTools()
const WARM_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const WARM_META = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': SERVER_INFO, 'io.modelcontextprotocol/clientCapabilities': {} }
for (const [headers, body] of [
	[{ 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/call', 'mcp-name': 'sync' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sync', arguments: {}, _meta: WARM_META } }],
	[{ 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: WARM_META } }],
	[{}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: SERVER_INFO } }],
	[{ 'mcp-protocol-version': LATEST_PROTOCOL_VERSION }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sync', arguments: {} } }],
	[{ 'mcp-protocol-version': LATEST_PROTOCOL_VERSION }, { jsonrpc: '2.0', method: 'notifications/initialized' }],
] as const)
	servedRequest(new Request('https://warm.invalid/', { method: 'POST', headers: { ...WARM_HEADERS, ...headers } }), body)
for (const era of ['modern', 'legacy'] as const) toolListText(AGENT_SCOPES, era)
