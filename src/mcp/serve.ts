import { createMcpHandler, McpServer, originValidationResponse, preloadSchemas, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { MAX_BODY_BYTES } from '../api/router'
import type { CommandName, CommandResult } from '../commands/registry'
import { runCommand } from '../commands/run'
import { log, unexpectedLine } from '../log'
import type { Scope } from '../scopes'
import { describeError } from '../wa/errors'
import { SERVER_INSTRUCTIONS } from './instructions'
import { allTools, toolsFor } from './tools'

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
// are made here. A handler cannot be warmed here: workerd refuses the timers and random values the SDK's request path uses at global scope.
preloadSchemas()
allTools()

/** One MCP request for one account, from a caller whose bearer carries `scopes`. The gateway has checked the bearer and the account name. */
export function serveMcp(request: Request, env: Env, account: string, scopes: readonly Scope[]): Promise<Response> {
	const refused = originValidationResponse(request, [new URL(request.url).hostname]) // a request from a web page, in the browser of whoever holds the token, is not a client
	if (refused) return Promise.resolve(refused)
	const run: Run = (command, params) => runCommand(env, account, command, params, scopes)
	return createMcpHandler(() => buildServer(run, scopes), { legacy: 'stateless', maxSubscriptions: 0, maxRequestBodySize: MAX_BODY_BYTES }).fetch(request)
}
