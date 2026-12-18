import { describe, expect, it, vi } from 'vitest'
import { serveMcp } from '../../src/mcp/serve'
import { allTools } from '../../src/mcp/tools'
import { newApiKey, sha256Hex } from '../../src/api-key'
import { forgetDeploymentAuth } from '../../src/deployment-auth'
import { captureLogs, withEnv } from '../helpers'
import { META } from './corpus'
import { AGENT_TEST_TOKEN, callTool, send, SPLIT_ENV } from './helpers'

const API = 'test-token' // the tests' own API_TOKEN, from vitest.config.ts

/** A deploy whose account only records what it is asked and with which scopes. */
const recording = (deploy: Env, answer: () => unknown = () => ({ ok: true, value: {} }), grants: unknown[] = []) => {
	const handed: { name: string; scopes: unknown }[] = []
	const execute = async (name: string, _params: unknown, caller: { scopes: unknown }) => {
		handed.push({ name, scopes: caller.scopes })
		return answer()
	}
	return { handed, deploy: { ...deploy, ACCOUNT: { getByName: () => ({ execute, deploymentAuth: async () => ({ keys: grants, pages: { secret: null, access: null } }) }) } as unknown as Env['ACCOUNT'] } }
}

describe('the scopes the MCP endpoint hands the account', () => {
	// A tool is a command and inherits the check inside `execute`, so nothing else fails if this endpoint granted every scope: it is the test that holds it.
	const DEPLOYS = { shared: withEnv({ AGENT_TOKEN: undefined }), split: SPLIT_ENV }

	it.each([
		['shared', 'the API token', API],
		['split', 'the agent token', AGENT_TEST_TOKEN],
	] as const)('is exactly read and sync for every tool, in a %s deploy, with %s', async (mode, _bearer, token) => {
		const { handed, deploy } = recording(DEPLOYS[mode])
		const tools = allTools().filter((tool) => tool.scope !== 'send') // the send tool is not listed to this bearer, and a call to it is no such tool
		for (const tool of tools) expect((await callTool(tool.definition.name, {}, { token, env: deploy })).isError, tool.definition.name).toBe(false)
		expect((await callTool('messages_send', {}, { token, env: deploy })).reply.json.error.code).toBe(-32602) // there is no such tool, for a caller that cannot send
		expect(handed).toHaveLength(tools.length)
		for (const { scopes } of handed) expect(scopes).toEqual(['read', 'sync']) // literal, so widening AGENT_SCOPES fails here too
		expect(handed.map(({ name }) => name)).toEqual(tools.map((tool) => tool.command)) // and each tool is its own command
	})

	it.each([
		['shared', false, ['read', 'sync']],
		['shared', true, ['read', 'sync', 'send']],
		['split', false, ['read', 'sync']],
		['split', true, ['read', 'sync', 'send']],
	] as const)('in a %s deploy, a generated key with send %s hands the account exactly %j, and the same tools', async (mode, maySend, scopes) => {
		forgetDeploymentAuth()
		const key = newApiKey()
		const { handed, deploy } = recording(DEPLOYS[mode], undefined, [{ id: 3, hash: await sha256Hex(key), send: maySend ? 'listed' : 'none' }])
		const tools = allTools().filter((tool) => maySend || tool.scope !== 'send') // the send tool is listed to a key that sends, and to no other
		for (const tool of tools) expect((await callTool(tool.definition.name, {}, { token: key, env: deploy })).isError, tool.definition.name).toBe(false)
		expect(handed).toHaveLength(tools.length)
		for (const { scopes: given } of handed) expect(given).toEqual(scopes) // literal lists
		const listed = await send('tools/list', {}, { token: key, env: deploy })
		expect(listed.json.result.tools.map((tool: { name: string }) => tool.name)).toEqual(tools.map((tool) => tool.definition.name))
	})

	it('hands the account nothing for a call that carries no valid bearer, and for a call that is not a tool call', async () => {
		const { handed, deploy } = recording(SPLIT_ENV)
		await callTool('chats_list', {}, { token: 'nope', env: deploy })
		await callTool('chats_list', {}, { token: null, env: deploy })
		await callTool('chats_list', {}, { token: API, env: deploy }) // the pages' password is not the agent's key in a split deploy
		await send('tools/list', {}, { env: deploy })
		await send('server/discover', {}, { env: deploy })
		await callTool('auth_start', { method: 'qr' }, { env: deploy }) // not a tool
		expect(handed).toEqual([])
	})

	it.each(['legacy', 'modern'] as const)('serves a caller only the tools its scopes allow, in the %s era: one that lacks sync is not listed the sync tool and cannot call it', async (era) => {
		const { handed, deploy } = recording(SPLIT_ENV)
		const post = async (method: string, params: Record<string, unknown>) => {
			const name: Record<string, string> = typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}
			const response = await serveMcp(
				new Request('https://example.test/v1/accounts/default/mcp', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(era === 'modern' ? { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...name } : { 'MCP-Protocol-Version': '2025-11-25' }) },
					body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: era === 'modern' ? { ...params, _meta: META } : params }),
				}),
				deploy,
				'default',
				{ scopes: ['read'], keyId: null }, // no bearer carries this today, so only a direct call shows that the lookup is the caller's tools and not every tool
			)
			const text = await response.text()
			return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text)
		}
		const listed = await post('tools/list', {})
		expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['account_status', 'chats_list', 'chats_get', 'chats_lookup', 'chats_find', 'messages_list', 'messages_search', 'messages_since', 'messages_get', 'contacts_list'])
		const called = await post('tools/call', { name: 'sync', arguments: {} })
		expect(called.error).toEqual({ code: -32602, message: 'there is no such tool' })
		await post('tools/call', { name: 'account_status', arguments: {} })
		expect(handed).toEqual([{ name: 'account.status', scopes: ['read'] }])
	})

	it.each(['legacy', 'modern'] as const)('lists the tools the bearer\'s scopes allow, and only those, in the %s era', async (era) => {
		const { json } = await send('tools/list', {}, { era })
		expect(json.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['account_status', 'sync', 'chats_list', 'chats_get', 'chats_lookup', 'chats_find', 'messages_list', 'messages_search', 'messages_since', 'messages_get', 'contacts_list', 'media_get']) // literal: the parity oracle shares the tool list with the endpoint
	})
})

describe('a call into the account that goes wrong', () => {
	it('is an internal error result that names nothing, with one error-level line of its own', async () => {
		const lines = captureLogs()
		const { deploy } = recording(SPLIT_ENV, () => {
			throw new Error('stub lost for 15550001111')
		})
		const { isError, value, reply } = await callTool('chats_list', {}, { env: deploy })
		expect(reply.status).toBe(200)
		expect(isError).toBe(true)
		expect(value).toEqual({ error: { code: 'internal', message: 'internal error' } })
		expect(lines).toEqual([{ kind: 'unexpected', surface: 'mcp', outcome: 'error', error: { code: 'internal', message: 'stub lost for <digits>' } }])
		expect(lines.methods).toEqual(['error'])
		vi.restoreAllMocks()
	})

	it('passes the retry time of a budget refusal on, and a held sync is a result', async () => {
		const { deploy: spent } = recording(SPLIT_ENV, () => ({ ok: false, code: 'budget', error: 'the day\'s allowance is spent', retryAfterSeconds: 120 }))
		expect((await callTool('sync', {}, { env: spent })).value).toEqual({ error: { code: 'budget', message: 'the day\'s allowance is spent', retryAfterSeconds: 120 } })
		const { deploy: held } = recording(SPLIT_ENV, () => ({ ok: true, value: { outcome: 'held', lastRunEndedAt: '2026-12-14T09:30:00.000Z', retryAfterMs: 5_000 } }))
		const result = await callTool('sync', {}, { env: held })
		expect(result.isError).toBe(false)
		expect(result.value).toEqual({ outcome: 'held', lastRunEndedAt: '2026-12-14T09:30:00.000Z', retryAfterMs: 5_000 })
	})
})
