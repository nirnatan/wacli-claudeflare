import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/server'
import { MAX_BODY_BYTES, MAX_DEPTH } from '../../src/api/router'
import { handleMcp, viaSdk } from '../../src/mcp/serve'
import { AGENT_SCOPES } from '../../src/scopes'
import { SERVER_INSTRUCTIONS } from '../../src/mcp/instructions'
import { api, captureLogs, withEnv } from '../helpers'
import { AGENT_TEST_TOKEN, MCP_PATH, send, SPLIT_ENV } from './helpers'

const API = 'test-token'
const UNSET = withEnv({ AGENT_TOKEN: undefined })
const SAME = withEnv({ AGENT_TOKEN: API })
const TOO_SHORT = withEnv({ AGENT_TOKEN: 'agent-key-too-short' })

describe('a client of the 2026-07-28 revision', () => {
	it('discovers the server without a handshake: versions, tools capability, instructions, and a cache hint', async () => {
		const { status, json } = await send('server/discover')
		expect(status).toBe(200)
		expect(json.result).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining(['2026-07-28']), capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS, ttlMs: expect.any(Number), cacheScope: expect.any(String) })
		expect(json.result.capabilities).toEqual({ tools: { listChanged: false } }) // no resources or prompts, and no list-changed notification: the list is the same for every request of a token
	})

	it('lists tools without a handshake, as one JSON response', async () => {
		const reply = await send('tools/list')
		expect(reply.status).toBe(200)
		expect(reply.headers.get('content-type')).toContain('application/json')
		expect(reply.json.result.resultType).toBe('complete')
		expect(reply.json.result.tools.length).toBeGreaterThan(0)
	})

	it('serves a call with no session id and mints none', async () => {
		const reply = await send('tools/list')
		expect(reply.headers.get('mcp-session-id')).toBeNull()
	})

	it('refuses a version it does not speak with the versions it does, as the revision says', async () => {
		const meta = { 'io.modelcontextprotocol/protocolVersion': '1900-01-01', 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} }
		const reply = await send('tools/list', {}, { rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } }), headers: { 'MCP-Protocol-Version': '1900-01-01' } })
		expect(reply.status).toBe(400)
		expect(reply.json.error).toMatchObject({ code: -32022, data: { supported: expect.arrayContaining(['2026-07-28']) } })
	})

	it('refuses a request whose header disagrees with its body', async () => {
		const reply = await send('tools/list', {}, { headers: { 'Mcp-Method': 'tools/call' } })
		expect(reply.status).toBe(400)
		expect(reply.json.error.code).toBe(-32020)
	})

	it('answers a method it has no handler for with 404 and -32601', async () => {
		for (const method of ['resources/list', 'prompts/list']) {
			const reply = await send(method)
			expect(reply.status).toBe(404)
			expect(reply.json.error.code).toBe(-32601)
		}
	})

	it('has a request it hands to the SDK answered as one it serves itself: a call naming its tool in Base64, and a tool it does not list', async () => {
		const base64 = (name: string) => ({ 'Mcp-Name': `=?base64?${btoa(name)}?=` })
		const served = await send('tools/call', { name: 'account_status', arguments: {} })
		const handed = await send('tools/call', { name: 'account_status', arguments: {} }, { headers: base64('account_status') })
		expect(handed.json.result).toEqual(served.json.result)
		const unknown = await send('tools/call', { name: 'auth_start', arguments: {} }, { headers: base64('auth_start') })
		expect(unknown.json.error).toEqual({ code: -32602, message: 'there is no such tool' })
	})

	it('refuses a subscription stream, so no request is held open for notifications that never come', async () => {
		const reply = await send('subscriptions/listen', { notifications: { toolsListChanged: true } })
		expect(reply.json.error).toMatchObject({ code: -32603, message: 'Subscription limit reached' })
	})
})

describe('a client of the 2025 revisions', () => {
	it('opens with initialize, is answered with its own version, and no session id', async () => {
		const reply = await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'old', version: '1' } }, { era: 'legacy', headers: { 'MCP-Protocol-Version': '' } })
		expect(reply.status).toBe(200)
		expect(reply.json.result).toMatchObject({ protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, instructions: SERVER_INSTRUCTIONS })
		expect(reply.headers.get('mcp-session-id')).toBeNull()
	})

	it.each(['2025-06-18', '2025-03-26'])('is answered for %s with that version too', async (protocolVersion) => {
		const reply = await send('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'old', version: '1' } }, { era: 'legacy' })
		expect(reply.json.result.protocolVersion).toBe(protocolVersion)
	})

	it('answers a version it does not know with the newest it speaks of those', async () => {
		const reply = await send('initialize', { protocolVersion: '2999-01-01', capabilities: {}, clientInfo: { name: 'old', version: '1' } }, { era: 'legacy' })
		expect(reply.json.result.protocolVersion).toMatch(/^20\d\d-\d\d-\d\d$/)
	})

	it('lists and calls tools after it, with only the version header', async () => {
		const list = await send('tools/list', {}, { era: 'legacy' })
		expect(list.json.result.tools.map((tool: { name: string }) => tool.name)).toContain('chats_list')
		expect(list.json.result).not.toHaveProperty('resultType') // a 2025 client has no such field
	})

	it('has its notifications accepted with 202 and no body', async () => {
		const response = await api(MCP_PATH(), {
			method: 'POST',
			token: AGENT_TEST_TOKEN,
			env: SPLIT_ENV,
			body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
			headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
		})
		expect(response.status).toBe(202)
		expect(await response.text()).toBe('')
	})

	it('has a ping answered', async () => {
		expect((await send('ping', {}, { era: 'legacy' })).json.result).toEqual({})
	})
})

describe('the endpoint', () => {
	const bare = (init: { method: string; body?: string; headers?: Record<string, string> }) =>
		api(MCP_PATH(), { method: init.method, ...(init.body === undefined ? {} : { body: init.body }), token: AGENT_TEST_TOKEN, env: SPLIT_ENV, headers: { Accept: 'application/json, text/event-stream', ...init.headers } })

	it.each(['GET', 'DELETE'])('answers %s with 405: there is no stream and no session to end', async (method) => {
		const response = await bare({ method })
		expect(response.status).toBe(405)
	})

	it('wants what the revisions say a client sends: an Accept of both types, and JSON as the content type', async () => {
		const json = { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' }
		const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
		expect((await bare({ method: 'POST', body, headers: { ...json, Accept: 'application/json' } })).status).toBe(406)
		expect((await bare({ method: 'POST', body, headers: { 'MCP-Protocol-Version': '2025-11-25', Accept: 'application/json, text/event-stream' } })).status).toBe(415)
	})

	it('answers a body that is not JSON with a JSON-RPC parse error', async () => {
		const reply = await send('tools/list', {}, { rawBody: '{ not json', era: 'legacy' })
		expect(reply.status).toBe(400)
		expect(reply.json.error.code).toBe(-32700)
	})

	it('refuses a body over the REST limit with 413, whatever its Content-Length says', async () => {
		const reply = await send('tools/list', {}, { rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(MAX_BODY_BYTES) } }), era: 'legacy' })
		expect(reply.status).toBe(413)
	})

	it('answers a body that is not UTF-8 with a JSON-RPC parse error', async () => {
		const response = await api(MCP_PATH(), { method: 'POST', body: new Uint8Array([0x7b, 0xff, 0x7d]), token: AGENT_TEST_TOKEN, env: SPLIT_ENV, headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' } })
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the body must be UTF-8' } })
	})

	it('refuses a batch before any call in it runs, with no command line', async () => {
		const lines = captureLogs()
		const call = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'chats_find', arguments: { name: 'ann' } } })
		const reply = await send('tools/call', {}, { rawBody: JSON.stringify([call(1), call(2)]), era: 'legacy' })
		expect(reply.status).toBe(400)
		expect(reply.json).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: a batch is not accepted; send one message per request' } })
		expect(lines).toEqual([])
	})

	it('refuses a request that nests deeper than a REST body may, its arguments or anything else, as invalid params and with no line, and takes them up to that depth', async () => {
		const nested = (levels: number): unknown => (levels === 0 ? 'x' : { a: nested(levels - 1) })
		const lines = captureLogs()
		const deep = await send('tools/call', { name: 'chats_list', arguments: { kind: nested(5_000) } })
		expect(deep.status).toBe(400)
		const REFUSED = { code: -32602, message: `Invalid params: the request nests deeper than ${MAX_DEPTH + 2} levels` }
		expect(deep.json.error).toEqual(REFUSED)
		const meta = await send('tools/list', { _meta: nested(40) }, { era: 'legacy' }) // deep outside any arguments
		expect(meta.status).toBe(400)
		expect(meta.json.error).toEqual(REFUSED)
		expect(lines).toEqual([])
		const allowed = await send('tools/call', { name: 'chats_list', arguments: { kind: nested(MAX_DEPTH - 2) } }) // the arguments object is the first level, as a REST body is
		expect(allowed.status).toBe(200)
		expect(JSON.parse(allowed.json.result.content[0].text).error.code).toBe('params') // it reached the command, whose schema refuses it
	})

	it('is a route of the account: a name the REST routes refuse is 404, and no other path under it is the endpoint', async () => {
		expect((await send('tools/list', {}, { account: 'Bad_Name' })).status).toBe(404)
		const other = await api(`${MCP_PATH()}/extra`, { method: 'POST', token: AGENT_TEST_TOKEN, env: SPLIT_ENV, body: '{}' })
		expect(other.status).toBe(404)
	})

	it('refuses a request from a web page of another origin, and takes one from its own', async () => {
		const foreign = await send('tools/list', {}, { headers: { Origin: 'https://evil.example' } })
		expect(foreign.status).toBe(403)
		const own = await send('tools/list', {}, { headers: { Origin: 'https://example.test' } })
		expect(own.status).toBe(200)
	})
})

describe('the bearer', () => {
	const call = (token: string | null, env: Env) => send('tools/list', {}, { token, env })

	const DEPLOYS = { shared: UNSET, split: SPLIT_ENV, 'misconfigured (the same value)': SAME, 'misconfigured (too short)': TOO_SHORT }

	const BEARERS = { 'the API token': API, 'the agent token': AGENT_TEST_TOKEN, 'a wrong token': 'nope', 'the short agent token': 'agent-key-too-short', 'no token': null }

	it.each([
		['shared', 'the API token', 200],
		['shared', 'the agent token', 401],
		['shared', 'no token', 401],
		['split', 'the agent token', 200],
		['split', 'the API token', 401],
		['split', 'a wrong token', 401],
		['split', 'no token', 401],
		['misconfigured (the same value)', 'the API token', 500],
		['misconfigured (too short)', 'the API token', 500],
		['misconfigured (too short)', 'the short agent token', 500],
		['misconfigured (the same value)', 'a wrong token', 401],
		['misconfigured (too short)', 'no token', 401],
	] as const)('in a %s deploy, %s gets %i', async (deploy, bearer, status) => {
		expect((await call(BEARERS[bearer], DEPLOYS[deploy])).status).toBe(status)
	})

	it('has a 401 that names the Bearer scheme and no authorization server, so a client holding a static token has no OAuth flow to start', async () => {
		for (const [token, env] of [[null, SPLIT_ENV], ['nope', SPLIT_ENV], [API, SPLIT_ENV]] as const) {
			const reply = await call(token, env)
			expect(reply.status).toBe(401)
			expect(reply.headers.get('www-authenticate')).toBe('Bearer')
			expect(reply.json).toEqual({ error: { code: 'unauthorized', message: 'a valid bearer token is required' } })
		}
		const misconfigured = await call(null, SAME)
		expect(misconfigured.headers.get('www-authenticate')).toBe('Bearer')
	})

	it('leaves the REST 401 as it was, with no challenge', async () => {
		const response = await api('/v1/accounts/default/chats', { token: null })
		expect(response.status).toBe(401)
		expect(response.headers.get('www-authenticate')).toBeNull()
	})

	it('writes no log line for a 401, as REST does', async () => {
		const lines = captureLogs()
		await call('nope', SPLIT_ENV)
		expect(lines).toEqual([])
	})

	it('serves no well-known document of an authorization server', async () => {
		for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/v1/accounts/default/mcp']) {
			expect((await api(path, { token: null })).status).toBeGreaterThanOrEqual(401)
		}
	})
})

describe('the SDK the endpoint hands what it does not serve', () => {
	it('lists the same tools the endpoint lists itself, should a list ever reach it', async () => {
		const body = { jsonrpc: '2.0', id: 4, method: 'tools/list' }
		const request = new Request('https://example.test/v1/accounts/default/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' } })
		const response = await viaSdk(request, () => Promise.reject(new Error('no call')), AGENT_SCOPES, body)
		const listed = JSON.parse(/^data: (.*)$/m.exec(await response.text())?.[1] ?? '')
		expect(listed.result).toEqual((await send('tools/list', {}, { era: 'legacy' })).json.result)
	})
})

describe('a failure inside the SDK', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	const request = (headers: Record<string, string> = {}) =>
		new Request('https://example.test/v1/accounts/default/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25', ...headers } })
	const LIST = { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }

	it('is the SDK\'s 500, and one error-level line that names the error\'s class and none of its text', async () => {
		const lines = captureLogs()
		const response = await handleMcp(() => {
			throw new TypeError('lost while reading MCP-Protocol-Version 15550001111')
		}, request(), LIST)
		expect(response.status).toBe(500)
		expect(await response.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' } })
		expect(lines).toEqual([{ kind: 'unexpected', surface: 'mcp', outcome: 'error', error: { code: 'internal', message: 'the MCP handler failed with TypeError' } }])
		expect(lines.methods).toEqual(['error'])
	})

	it('names no class it cannot trust as a word', async () => {
		const lines = captureLogs()
		await handleMcp(() => {
			throw Object.assign(new Error('lost'), { name: 'name from 15550001111' })
		}, request(), LIST)
		expect(lines).toEqual([expect.objectContaining({ kind: 'unexpected', error: { code: 'internal', message: 'the MCP handler failed with Error' } })])
	})

	it('writes nothing for a refusal the SDK reports to the same hook, which is the caller\'s', async () => {
		const lines = captureLogs()
		const response = await handleMcp(() => new McpServer({ name: 't', version: '1' }), request({ Accept: 'application/json' }), LIST)
		expect(response.status).toBe(406)
		expect(lines).toEqual([])
	})
})
