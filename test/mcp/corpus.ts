/** Requests a client of either era sends, well formed or not, for comparing the endpoint's answers with the SDK's (`test/mcp/parity.test.ts`). */
export interface Case {
	readonly name: string
	readonly method: string
	readonly headers: Record<string, string>
	readonly body?: string
	readonly account?: Answer // what the account answers a tool call; the parity test's own stub, `ok` when absent
}

export type Answer = 'ok' | 'budget' | 'held' | 'throws'

export const ACCEPT = 'application/json, text/event-stream'
const JSON_TYPE = 'application/json'
export const MODERN = '2026-07-28'
export const CLIENT = { name: 'corpus', version: '1' }
export const META = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': CLIENT, 'io.modelcontextprotocol/clientCapabilities': {} }

const post = (name: string, body: unknown, headers: Record<string, string>): Case => ({
	name,
	method: 'POST',
	headers: { 'Content-Type': JSON_TYPE, Accept: ACCEPT, ...headers },
	body: typeof body === 'string' ? body : JSON.stringify(body),
})

const legacy = (name: string, message: Record<string, unknown>, headers: Record<string, string> = { 'MCP-Protocol-Version': '2025-11-25' }): Case => post(`2025: ${name}`, { jsonrpc: '2.0', ...message }, headers)

export const modernHeaders = (method: string, toolName?: string): Record<string, string> => ({ 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method, ...(toolName === undefined ? {} : { 'Mcp-Name': toolName }) })

interface ModernOptions {
	id?: unknown
	notification?: boolean
	headers?: Record<string, string>
	meta?: unknown // null leaves the envelope out
}

const modern = (name: string, method: string, params: Record<string, unknown> = {}, { id = 1, notification = false, headers = modernHeaders(method, typeof params.name === 'string' ? params.name : undefined), meta = META }: ModernOptions = {}): Case =>
	post(`2026: ${name}`, { jsonrpc: '2.0', ...(notification ? {} : { id }), method, params: { ...params, ...(meta === null ? {} : { _meta: meta }) } }, headers)

const initialize = (protocolVersion: unknown) => ({ id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: CLIENT } })
const call = (name: unknown, args?: unknown) => ({ id: 2, method: 'tools/call', params: { name, ...(args === undefined ? {} : { arguments: args }) } })
const answering = (account: Answer, c: Case): Case => ({ ...c, name: `${c.name}, the account answering ${account}`, account })
const withHeaders = (suffix: string, headers: Record<string, string>, c: Case): Case => ({ ...c, name: `${c.name}, ${suffix}`, headers: { ...c.headers, ...headers } })
const legacyList = legacy('tools/list', { id: 4, method: 'tools/list' })
const modernList = modern('tools/list', 'tools/list')
const legacyCall = legacy('tools/call', call('account_status', {}))
const modernCall = modern('tools/call', 'tools/call', { name: 'account_status', arguments: {} })

export const CASES: readonly Case[] = [
	legacy('initialize, no version header', initialize('2025-11-25'), {}),
	legacy('initialize 2025-11-25', initialize('2025-11-25')),
	legacy('initialize 2025-06-18', initialize('2025-06-18'), { 'MCP-Protocol-Version': '2025-06-18' }),
	legacy('initialize 2025-03-26', initialize('2025-03-26'), {}),
	legacy('initialize 2024-11-05', initialize('2024-11-05'), {}),
	legacy('initialize of an unknown version', initialize('2999-01-01'), {}),
	legacy('initialize with no version', { id: 1, method: 'initialize', params: { capabilities: {}, clientInfo: CLIENT } }, {}),
	legacy('initialize with a modern header', initialize('2025-11-25'), { 'MCP-Protocol-Version': MODERN }),
	legacy('initialize with a string id', { ...initialize('2025-11-25'), id: 'a' }, {}),
	legacy('initialized notification', { method: 'notifications/initialized' }),
	legacy('cancelled notification', { method: 'notifications/cancelled', params: { requestId: 1 } }),
	legacy('ping', { id: 3, method: 'ping' }),
	legacy('ping with params', { id: 3, method: 'ping', params: {} }),
	legacy('tools/list', { id: 4, method: 'tools/list' }),
	legacy('tools/list with params', { id: 4, method: 'tools/list', params: { cursor: 'x' } }),
	legacy('tools/list, no version header', { id: 4, method: 'tools/list' }, {}),
	legacy('tools/list, 2025-06-18', { id: 4, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' }),
	legacy('tools/list, 2025-03-26', { id: 4, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-03-26' }),
	legacy('tools/list, 2024-11-05', { id: 4, method: 'tools/list' }, { 'MCP-Protocol-Version': '2024-11-05' }),
	legacy('tools/list, an unknown version header', { id: 4, method: 'tools/list' }, { 'MCP-Protocol-Version': '1999-01-01' }),
	legacy('tools/call', call('account_status', {})),
	legacy('tools/call with no arguments', call('account_status')),
	legacy('tools/call refused by the command', call('account_status', { connect: true })),
	legacy('tools/call of an unknown tool', call('auth_start', { method: 'qr' })),
	legacy('tools/call with a name that is not a string', call(7, {})),
	legacy('tools/call with arguments that are not an object', call('account_status', [1])),
	legacy('tools/call with no params', { id: 2, method: 'tools/call' }),
	legacy('an unknown method', { id: 5, method: 'resources/list' }),
	legacy('server/discover with no envelope', { id: 5, method: 'server/discover' }),
	legacy('logging/setLevel', { id: 5, method: 'logging/setLevel', params: { level: 'info' } }),
	legacy('a response posted', { id: 9, result: {} }),
	legacy('an error response posted', { id: 9, error: { code: 1, message: 'x' } }),
	legacy('a message with no jsonrpc', { id: 1, method: 'ping' }),
	post('2025: no jsonrpc field', { id: 1, method: 'ping' }, { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: jsonrpc 1.0', { jsonrpc: '1.0', id: 1, method: 'ping' }, { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: a null id', { jsonrpc: '2.0', id: null, method: 'ping' }, { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: a fractional id', { jsonrpc: '2.0', id: 1.5, method: 'ping' }, { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: a method that is not a string', { jsonrpc: '2.0', id: 1, method: 7 }, { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: params that are an array', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: [] }, { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: a JSON string', '"hello"', { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: a JSON number', '7', { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: null', 'null', { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: an empty body', '', { 'MCP-Protocol-Version': '2025-11-25' }),
	post('2025: Accept of JSON only', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-11-25', Accept: JSON_TYPE }),
	post('2025: Accept of the stream only', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-11-25', Accept: 'text/event-stream' }),
	{ name: '2025: no Accept', method: 'POST', headers: { 'Content-Type': JSON_TYPE, 'MCP-Protocol-Version': '2025-11-25' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) },
	post('2025: Accept of anything', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-11-25', Accept: '*/*' }),
	post('2025: a JSON content type with a charset', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-11-25', 'Content-Type': 'application/json; charset=utf-8' }),
	post('2025: a notification with Accept of JSON only', { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'MCP-Protocol-Version': '2025-11-25', Accept: JSON_TYPE }),
	{ name: 'GET', method: 'GET', headers: { Accept: ACCEPT } },
	{ name: 'GET of the stream', method: 'GET', headers: { Accept: 'text/event-stream', 'MCP-Protocol-Version': '2025-11-25' } },
	{ name: 'DELETE', method: 'DELETE', headers: { Accept: ACCEPT, 'MCP-Protocol-Version': '2025-11-25' } },
	{ name: 'PUT', method: 'PUT', headers: { Accept: ACCEPT, 'Content-Type': JSON_TYPE }, body: '{}' },
	{ name: 'POST of text', method: 'POST', headers: { Accept: ACCEPT, 'Content-Type': 'text/plain' }, body: '{}' },
	{ name: 'POST with no content type', method: 'POST', headers: { Accept: ACCEPT }, body: '{}' },

	modern('server/discover', 'server/discover'),
	modern('tools/list', 'tools/list'),
	modern('tools/list with a cursor', 'tools/list', { cursor: 'x' }),
	modern('tools/call', 'tools/call', { name: 'account_status', arguments: {} }),
	modern('tools/call with no arguments', 'tools/call', { name: 'account_status' }),
	modern('tools/call refused by the command', 'tools/call', { name: 'account_status', arguments: { connect: true } }),
	modern('tools/call of an unknown tool', 'tools/call', { name: 'auth_start', arguments: {} }),
	modern('tools/call with arguments that are not an object', 'tools/call', { name: 'account_status', arguments: 'x' }),
	modern('tools/call with a name that is not a string', 'tools/call', { name: 7 }, { headers: modernHeaders('tools/call') }),
	modern('tools/call with no name', 'tools/call', {}, { headers: modernHeaders('tools/call') }),
	modern('tools/call with no Mcp-Name', 'tools/call', { name: 'account_status', arguments: {} }, { headers: modernHeaders('tools/call') }),
	modern('tools/call whose Mcp-Name disagrees', 'tools/call', { name: 'account_status', arguments: {} }, { headers: modernHeaders('tools/call', 'sync') }),
	modern('tools/call with Mcp-Name in base64', 'tools/call', { name: 'account_status', arguments: {} }, { headers: modernHeaders('tools/call', `=?base64?${btoa('account_status')}?=`) }),
	modern('tools/call with Mcp-Name in bad base64', 'tools/call', { name: 'account_status', arguments: {} }, { headers: modernHeaders('tools/call', '=?base64?***?=') }),
	modern('tools/call whose name and Mcp-Name are the same encoded value', 'tools/call', { name: '=?base64?YQ==?=', arguments: {} }),
	modern('tools/call whose name and Mcp-Name are an encoded tool name', 'tools/call', { name: `=?base64?${btoa('account_status')}?=`, arguments: {} }),
	modern('tools/call whose name and Mcp-Name are the shortest encoded form', 'tools/call', { name: '=?base64?=', arguments: {} }),
	modern('tools/call whose name and Mcp-Name are bad base64', 'tools/call', { name: '=?base64?***?=', arguments: {} }),
	modern('tools/call with Mcp-Name padded by spaces', 'tools/call', { name: 'account_status', arguments: {} }, { headers: modernHeaders('tools/call', ' account_status ') }),
	modern('ping', 'ping'),
	modern('an unknown method', 'resources/list'),
	modern('prompts/list', 'prompts/list'),
	modern('initialize with an envelope', 'initialize', { protocolVersion: MODERN, capabilities: {}, clientInfo: CLIENT }),
	modern('subscriptions/listen', 'subscriptions/listen', { notifications: { toolsListChanged: true } }),
	modern('logging/setLevel', 'logging/setLevel', { level: 'info' }),
	modern('a notification', 'notifications/cancelled', { requestId: 1 }, { notification: true }),
	modern('a notification with no Mcp-Method', 'notifications/cancelled', { requestId: 1 }, { notification: true, headers: { 'MCP-Protocol-Version': MODERN } }),
	modern('a notification with no headers', 'notifications/cancelled', { requestId: 1 }, { notification: true, headers: {} }),
	modern('a notification whose header names another version', 'notifications/cancelled', { requestId: 1 }, { notification: true, headers: { 'MCP-Protocol-Version': '2025-11-25' } }),
	modern('a notification of an unknown version', 'notifications/cancelled', { requestId: 1 }, { notification: true, meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2999-01-01' }, headers: { 'MCP-Protocol-Version': '2999-01-01', 'Mcp-Method': 'notifications/cancelled' } }),
	modern('a notification of a 2025 version in its envelope', 'notifications/cancelled', { requestId: 1 }, { notification: true, meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' }, headers: { 'MCP-Protocol-Version': '2025-11-25' } }),
	modern('a notification with an envelope of no version', 'notifications/cancelled', { requestId: 1 }, { notification: true, meta: { 'io.modelcontextprotocol/protocolVersion': 7 }, headers: {} }),
	modern('a notification with the modern header and no envelope', 'notifications/cancelled', { requestId: 1 }, { notification: true, meta: null }),
	modern('a notification whose Mcp-Method disagrees', 'notifications/cancelled', { requestId: 1 }, { notification: true, headers: modernHeaders('notifications/initialized') }),
	modern('a string id', 'tools/list', {}, { id: 'x' }),
	modern('Mcp-Method disagrees', 'tools/list', {}, { headers: modernHeaders('tools/call') }),
	modern('no Mcp-Method', 'tools/list', {}, { headers: { 'MCP-Protocol-Version': MODERN } }),
	modern('no version header', 'tools/list', {}, { headers: { 'Mcp-Method': 'tools/list' } }),
	modern('a version header of 2025', 'tools/list', {}, { headers: { 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Method': 'tools/list' } }),
	modern('headers padded by spaces', 'tools/list', {}, { headers: { 'MCP-Protocol-Version': ` ${MODERN}\t`, 'Mcp-Method': ' tools/list ' } }),
	modern('an unsupported version', 'tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2999-01-01' }, headers: { 'MCP-Protocol-Version': '2999-01-01', 'Mcp-Method': 'tools/list' } }),
	modern('a 2025 version in the envelope', 'tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' }, headers: { 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Method': 'tools/list' } }),
	modern('an envelope with no client info', 'tools/list', {}, { meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} } }),
	modern('an envelope with no capabilities', 'tools/list', {}, { meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': CLIENT } }),
	modern('an envelope whose client info is not an object', 'tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/clientInfo': 'x' } }),
	modern('an envelope whose client info has no version', 'tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/clientInfo': { name: 'x' } } }),
	modern('an envelope whose version is not a string', 'tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/protocolVersion': 7 } }),
	modern('an envelope with more keys', 'tools/list', {}, { meta: { ...META, 'io.modelcontextprotocol/logLevel': 'info', progressToken: 1, other: true } }),
	modern('an envelope that is not an object', 'tools/list', {}, { meta: 'x' }),
	modern('the modern header and no envelope', 'tools/list', {}, { meta: null }),
	modern('the modern header and an empty envelope', 'tools/list', {}, { meta: {} }),
	modern('an id that is null', 'tools/list', {}, { id: null }),
	post('2026: params that are not an object', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: 'x' }, modernHeaders('tools/list')),
	post('2026: Accept of JSON only', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } }, { ...modernHeaders('tools/list'), Accept: JSON_TYPE }),
	post('2026: Accept of the stream only', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } }, { ...modernHeaders('tools/list'), Accept: 'text/event-stream' }),
	post('2026: no Accept', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } }, { ...modernHeaders('tools/list'), Accept: '' }),
	post('2026: a response posted', { jsonrpc: '2.0', id: 1, result: {} }, modernHeaders('tools/list')),
	...[legacyList, modernList, legacyCall, modernCall].flatMap((c) => [
		withHeaders('from its own origin', { Origin: 'https://example.test' }, c),
		withHeaders('from a foreign origin', { Origin: 'https://evil.test' }, c),
		withHeaders('from the null origin', { Origin: 'null' }, c),
		withHeaders('Accept with the stream first', { Accept: 'text/event-stream, application/json' }, c),
		withHeaders('Accept with q-values', { Accept: 'application/json;q=0.9, text/event-stream;q=0.8' }, c),
		withHeaders('Accept with a zero q-value', { Accept: 'application/json, text/event-stream;q=0' }, c),
		withHeaders('Accept with a wildcard and a q-value', { Accept: 'text/*;q=0.5, application/json' }, c),
		withHeaders('a content type with a charset', { 'Content-Type': 'application/json; charset=utf-8' }, c),
		withHeaders('a content type in capitals', { 'Content-Type': 'APPLICATION/JSON' }, c),
	]),
	...[legacyCall, modernCall].flatMap((c) => (['budget', 'held', 'throws'] as const).map((account) => answering(account, c))),
	answering('throws', legacy('tools/list', { id: 4, method: 'tools/list' })),
	...[0, 1.5, null, 'a'].flatMap((id) => [
		legacy(`tools/list with the id ${JSON.stringify(id)}`, { id, method: 'tools/list' }),
		legacy(`tools/call with the id ${JSON.stringify(id)}`, { ...call('account_status', {}), id }),
		legacy(`ping with the id ${JSON.stringify(id)}`, { id, method: 'ping' }),
		legacy(`initialize with the id ${JSON.stringify(id)}`, { ...initialize('2025-11-25'), id }, {}),
		modern(`tools/list with the id ${JSON.stringify(id)}`, 'tools/list', {}, { id }),
		modern(`tools/call with the id ${JSON.stringify(id)}`, 'tools/call', { name: 'account_status', arguments: {} }, { id }),
		modern(`server/discover with the id ${JSON.stringify(id)}`, 'server/discover', {}, { id }),
	]),
	legacy('tools/list with no id', { method: 'tools/list' }),
	legacy('tools/call with no id', { method: 'tools/call', params: { name: 'account_status', arguments: {} } }),
	modern('tools/call with no id', 'tools/call', { name: 'account_status', arguments: {} }, { notification: true }),
	legacy('tools/call with null arguments', call('account_status', null)),
	modern('tools/call with null arguments', 'tools/call', { name: 'account_status', arguments: null }),
	legacy('tools/call of a tool with arguments that it refuses', call('chats_list', { limit: 0 })),
	modern('tools/call of a tool with arguments that it refuses', 'tools/call', { name: 'chats_list', arguments: { limit: 0 } }),
	legacy('initialize 2024-10-07', initialize('2024-10-07'), {}),
	legacy('initialize 2025-06-18 with no header', initialize('2025-06-18'), {}),
	legacy('initialize with a version that is not a string', initialize(7), {}),
	legacy('tools/call with the modern header and no envelope', call('account_status', {}), modernHeaders('tools/call', 'account_status')),
	legacy('ping with the modern headers', { id: 3, method: 'ping' }, modernHeaders('ping')),
	modern('tools/call with an envelope and the 2025 header', 'tools/call', { name: 'account_status', arguments: {} }, { headers: { 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'account_status' } }),
	modern('tools/call with an envelope and no headers', 'tools/call', { name: 'account_status', arguments: {} }, { headers: {} }),
	modern('tools/list with an envelope and the 2025-03-26 header', 'tools/list', {}, { headers: { 'MCP-Protocol-Version': '2025-03-26', 'Mcp-Method': 'tools/list' } }),
	modern('server/discover with the 2025 header', 'server/discover', {}, { headers: { 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Method': 'server/discover' } }),
]

/** What the official clients send, as `test/mcp/clients.test.ts` runs them: the 1.x and 2.x clients at their default (2025-11-25), and 2.x pinned to 2026-07-28. */
const VERSION = { 'MCP-Protocol-Version': '2025-11-25' }
export const CLIENT_CASES: readonly Case[] = [
	post('client 2025: initialize', { method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: CLIENT }, jsonrpc: '2.0', id: 0 }, {}),
	post('client 2025: initialized', { jsonrpc: '2.0', method: 'notifications/initialized' }, VERSION),
	{ name: 'client 2025: the stream it tries to open', method: 'GET', headers: { Accept: 'text/event-stream', ...VERSION } },
	post('client 2025: tools/list', { method: 'tools/list', jsonrpc: '2.0', id: 1 }, VERSION),
	post('client 2025: tools/call', { method: 'tools/call', params: { name: 'account_status', arguments: {} }, jsonrpc: '2.0', id: 2 }, VERSION),
	post('client 2026: server/discover', { jsonrpc: '2.0', id: 'server-discover-probe-1', method: 'server/discover', params: { _meta: META } }, modernHeaders('server/discover')),
	post('client 2026: tools/list', { method: 'tools/list', jsonrpc: '2.0', id: 0, params: { _meta: META } }, modernHeaders('tools/list')),
	post('client 2026: tools/call', { method: 'tools/call', params: { name: 'account_status', arguments: {}, _meta: META }, jsonrpc: '2.0', id: 1 }, modernHeaders('tools/call', 'account_status')),
	post('client 2026: tools/call of a tool with arguments', { method: 'tools/call', params: { name: 'chats_list', arguments: { limit: 2 }, _meta: META }, jsonrpc: '2.0', id: 2 }, modernHeaders('tools/call', 'chats_list')),
	post('client 2025: tools/call of a tool with arguments', { method: 'tools/call', params: { name: 'chats_list', arguments: { limit: 2 } }, jsonrpc: '2.0', id: 3 }, VERSION),
]
