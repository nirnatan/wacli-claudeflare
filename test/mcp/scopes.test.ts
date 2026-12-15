import { describe, expect, it, vi } from 'vitest'
import { serveMcp } from '../../src/mcp/serve'
import { allTools } from '../../src/mcp/tools'
import { captureLogs, withEnv } from '../helpers'
import { AGENT_TEST_TOKEN, callTool, send, SPLIT_ENV } from './helpers'

const API = 'test-token' // the tests' own API_TOKEN, from vitest.config.ts

/** A deploy whose account only records what it is asked and with which scopes. */
const recording = (deploy: Env, answer: () => unknown = () => ({ ok: true, value: {} })) => {
	const handed: { name: string; scopes: unknown }[] = []
	const execute = async (name: string, _params: unknown, scopes: unknown) => {
		handed.push({ name, scopes })
		return answer()
	}
	return { handed, deploy: { ...deploy, ACCOUNT: { getByName: () => ({ execute }) } as unknown as Env['ACCOUNT'] } }
}

describe('the scopes the MCP endpoint hands the account', () => {
	// A tool is a command and inherits the check inside `execute`, so nothing else fails if this endpoint granted every scope: it is the test that holds it.
	const DEPLOYS = { shared: withEnv({ AGENT_TOKEN: undefined }), split: SPLIT_ENV }

	it.each([
		['shared', 'the API token', API],
		['split', 'the agent token', AGENT_TEST_TOKEN],
	] as const)('is exactly read and sync for every tool, in a %s deploy, with %s', async (mode, _bearer, token) => {
		const { handed, deploy } = recording(DEPLOYS[mode])
		for (const tool of allTools()) expect((await callTool(tool.definition.name, {}, { token, env: deploy })).isError, tool.definition.name).toBe(false)
		expect(handed).toHaveLength(allTools().length)
		for (const { scopes } of handed) expect(scopes).toEqual(['read', 'sync']) // literal, so widening AGENT_SCOPES fails here too
		expect(handed.map(({ name }) => name)).toEqual(allTools().map((tool) => tool.command)) // and each tool is its own command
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

	it('serves a caller only the tools its scopes allow: one that lacks sync is not listed the sync tool and cannot call it', async () => {
		const { handed, deploy } = recording(SPLIT_ENV)
		const post = (method: string, params: Record<string, unknown>) =>
			serveMcp(
				new Request('https://example.test/v1/accounts/default/mcp', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
					body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
				}),
				deploy,
				'default',
				['read'], // no bearer carries this today, so only a direct call shows that the lookup is the caller's tools and not every tool
			)
		const listed = JSON.parse(/^data: (.*)$/m.exec(await (await post('tools/list', {})).text())?.[1] ?? 'null')
		expect(listed.result.tools.map((tool: { name: string }) => tool.name)).not.toContain('sync')
		const called = JSON.parse(/^data: (.*)$/m.exec(await (await post('tools/call', { name: 'sync', arguments: {} })).text())?.[1] ?? 'null')
		expect(called.error).toEqual({ code: -32602, message: 'there is no such tool' })
		expect(handed).toEqual([])
	})

	it('lists the tools the bearer\'s scopes allow, and only those', async () => {
		const { json } = await send('tools/list')
		expect(json.result.tools.map((tool: { name: string }) => tool.name)).toEqual(allTools().map((tool) => tool.definition.name))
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
