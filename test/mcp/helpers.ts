import { api, asAgent, SPLIT_ENV, AGENT_TEST_TOKEN } from '../helpers'

/** Fields and values of results that a description names in backticks; `test/mcp/calls.test.ts` finds each in a real result. A parameter is checked against the tool's own schema instead. */
export const RESULT_NAMES = ['syncedAt', 'nextSyncAt', 'whatsapp', 'linked', 'ownerAction', 'sending', 'lastSync', 'outcome', 'ok', 'lastRunEndedAt', 'retryAfterMs', 'id', 'group', 'memberCount', 'members', 'isExcerpt', 'people', 'groups', 'chat', 'matchedName', 'chatName', 'nextCursor', 'media']

export const MCP_PATH = (account = 'default'): string => `/v1/accounts/${account}/mcp`

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} }
const ACCEPT = 'application/json, text/event-stream'

export type Era = 'modern' | 'legacy'

export interface Reply {
	status: number
	headers: Headers
	json: any // a JSON-RPC response, or the error body of a refusal before the protocol
}

/** The JSON of a reply, whether the server answered with one object or with an event stream of one message. */
async function read(response: Response): Promise<Reply> {
	const text = await response.text()
	const data = /^data: (.*)$/m.exec(text)?.[1]
	return { status: response.status, headers: response.headers, json: text === '' ? null : JSON.parse(data ?? text) }
}

interface Options {
	era?: Era
	account?: string
	token?: string | null
	env?: Env
	headers?: Record<string, string>
	rawBody?: string
}

/** One request as a client of an era sends it: a 2026-07-28 request carries its version in `_meta` and the method in headers, a 2025 one has only the version header. */
export async function send(method: string, params: Record<string, unknown> = {}, { era = 'modern', account, token = AGENT_TEST_TOKEN, env, headers = {}, rawBody }: Options = {}): Promise<Reply> {
	const name = typeof params.name === 'string' ? params.name : undefined
	const eraHeaders: Record<string, string> =
		era === 'modern' ? { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(name === undefined || method !== 'tools/call' ? {} : { 'Mcp-Name': name }) } : { 'MCP-Protocol-Version': '2025-11-25' }
	const message = { jsonrpc: '2.0', id: 1, method, params: era === 'modern' ? { ...params, _meta: META } : params }
	const response = await api(MCP_PATH(account), {
		method: 'POST',
		body: rawBody ?? JSON.stringify(message),
		token,
		env: env ?? SPLIT_ENV,
		headers: { 'Content-Type': 'application/json', Accept: ACCEPT, ...eraHeaders, ...headers },
	})
	return read(response)
}

/** `tools/call` for a tool, and the text of its result parsed back. */
export async function callTool(name: string, args: Record<string, unknown> = {}, options: Options = {}): Promise<{ reply: Reply; isError: boolean; value: any }> {
	const reply = await send('tools/call', { name, arguments: args }, options)
	const result = reply.json?.result
	return { reply, isError: result?.isError === true, value: result ? JSON.parse(result.content[0].text) : undefined }
}

export { asAgent, AGENT_TEST_TOKEN, SPLIT_ENV }
