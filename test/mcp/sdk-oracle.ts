// The endpoint as it was built on the SDK alone (before `perf-mcp-first-call`), kept as the oracle `test/mcp/parity.test.ts` compares the endpoint with.
import { createMcpHandler, isJsonContentType, McpServer, originValidationResponse, preloadSchemas, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { MAX_BODY_BYTES, MAX_DEPTH, readBody, tooDeep } from '../../src/api/router'
import type { CommandName, CommandResult } from '../../src/commands/registry'
import { runCommand } from '../../src/commands/run'
import { log, unexpectedLine } from '../../src/log'
import type { Caller, Scope } from '../../src/scopes'
import { describeError } from '../../src/wa/errors'
import { SERVER_INSTRUCTIONS } from '../../src/mcp/instructions'
import { allTools, toolsFor } from '../../src/mcp/tools'

/** A command's refusal as the model reads it: the service's own words and code, and for `budget` when to retry. Never anything the caller sent. */
const failure = (error: { code: string; message: string; retryAfterSeconds?: number }): CallToolResult => ({
	isError: true,
	content: [{ type: 'text', text: JSON.stringify({ error }) }],
})

type Run = (command: CommandName, params: unknown) => Promise<CommandResult<CommandName>>

function buildServer(run: Run, scopes: readonly Scope[]): McpServer {
	const mcp = new McpServer({ name: 'wacli-claudeflare', version: '1' }, { capabilities: { tools: { listChanged: false } }, instructions: SERVER_INSTRUCTIONS })
	const { server } = mcp // the tools are not registered one by one: each is a command, so its schema and its refusals are the command's own, and the SDK's own validation would answer in other words
	server.setRequestHandler('tools/list', () => ({ tools: toolsFor(scopes).map((tool) => tool.definition) }))
	server.setRequestHandler('tools/call', async (request): Promise<CallToolResult> => {
		const tool = toolsFor(scopes).find((candidate) => candidate.definition.name === request.params.name)
		if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'there is no such tool') // the name is the caller's, so it is not quoted
		try {
			const result = await run(tool.command, request.params.arguments ?? {})
			if (!result.ok) return failure({ code: result.code, message: result.error, ...(result.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.retryAfterSeconds }) })
			return { content: [{ type: 'text', text: JSON.stringify(result.value) }] }
		} catch (err) {
			log(unexpectedLine('mcp', describeError(err))) // a call into the account that threw: the caller sees only that
			return failure({ code: 'internal', message: 'internal error' })
		}
	})
	return mcp
}

// The first request through the SDK in a fresh isolate costs more than a warm one (measured in Node, cold: 7.5 ms for a tools/list, 4.9 ms after preloadSchemas,
// against 0.07 ms warm), and a Free plan Worker request gets 10 ms of CPU. Module evaluation is not billed to a request, so the SDK's schemas and the tool list
// are made here. A handler cannot be warmed here: workerd refuses the timers and random values the SDK uses at global scope.
preloadSchemas()
allTools()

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

/** The SDK's answer, as `serveMcp` hands it a request it does not answer itself. */
export const sdkAnswer = (request: Request, run: Run, scopes: readonly Scope[], body: unknown): Promise<Response> => handleMcp(() => buildServer(run, scopes), request, body)

/** One MCP request for one account, from a caller whose bearer carries `scopes`. The gateway has checked the bearer and the account name. */
export async function serveMcp(request: Request, env: Env, account: string, caller: Caller): Promise<Response> {
	const refused = originValidationResponse(request, [new URL(request.url).hostname]) // a request from a web page, in the browser of whoever holds the token, is not a client
	if (refused) return refused
	const factory = () => buildServer((command, params) => runCommand(env, account, command, params, caller), caller.scopes)
	if (request.method !== 'POST' || !isJsonContentType(request.headers.get('content-type'))) return handleMcp(factory, request, undefined) // the SDK answers 405 or 415, and reads no body
	const body = await parsedBody(request)
	return body instanceof Response ? body : handleMcp(factory, request, body)
}
