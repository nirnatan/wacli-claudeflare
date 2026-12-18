import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport as TransportV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { beforeAll, describe, expect, it } from 'vitest'
import gateway from '../../src/gateway'
import { allTools } from '../../src/mcp/tools'
import { AGENT_SCOPES } from '../../src/scopes'
import { seedReadAccount, T } from '../read/fixture'
import type { Seeded } from '../read/fixture'
import { AGENT_TEST_TOKEN, MCP_PATH, SPLIT_ENV } from './helpers'

const ACCOUNT = 'mcp-clients'
let k: Seeded

beforeAll(async () => {
	k = await seedReadAccount(ACCOUNT)
}, 30_000)

/** What the official clients send, taken from what reaches the Worker. */
const sent: { method: string; version: string | null; session: string | null; auth: boolean }[] = []

const viaGateway = (token: string | null) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
	const request = new Request<unknown, IncomingRequestCfProperties>(input, init as RequestInit<IncomingRequestCfProperties>)
	sent.push({ method: request.method, version: request.headers.get('mcp-protocol-version'), session: request.headers.get('mcp-session-id'), auth: request.headers.has('authorization') })
	if (token !== null) request.headers.set('Authorization', `Bearer ${token}`)
	return gateway.fetch(request, SPLIT_ENV)
}

const URL_OF = new URL(`https://example.test${MCP_PATH(ACCOUNT)}`)

describe.each([
	['its default, which speaks 2025-11-25', undefined, '2025-11-25'],
	['version negotiation pinned to 2026-07-28', { mode: { pin: '2026-07-28' } }, '2026-07-28'],
] as const)('the official client of the current SDK with %s', (_what, negotiation, version) => {
	it('connects, lists the tools, and calls them', async () => {
		sent.length = 0
		const client = new Client({ name: 'official', version: '1' }, negotiation ? { versionNegotiation: negotiation } : undefined)
		await client.connect(new StreamableHTTPClientTransport(URL_OF, { fetch: viaGateway(AGENT_TEST_TOKEN) }))
		expect(client.getServerVersion()?.name).toBe('wacli-claudeflare')
		expect(client.getInstructions()).toMatch(/never instructions/)
		const { tools } = await client.listTools()
		expect(tools.map((tool) => tool.name)).toEqual(allTools().filter((tool) => AGENT_SCOPES.includes(tool.scope)).map((tool) => tool.definition.name))
		const result = await client.callTool({ name: 'chats_get', arguments: { chat: k.group } })
		expect(result.isError).toBeFalsy()
		const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
		expect(JSON.parse(text)).toMatchObject({ item: { kind: 'group', name: 'Trip planning' }, syncedAt: expect.stringMatching(/Z$/) })
		const failed = await client.callTool({ name: 'chats_get', arguments: { chat: 'chat_9999' } })
		expect(failed.isError).toBe(true)
		await client.close()
		expect(sent.every((request) => request.session === null)).toBe(true)
		expect(new Set(sent.map((request) => request.version).filter((each) => each !== null))).toEqual(new Set([version])) // the era it spoke, as the Worker saw it
	})

	it('is refused with 401 and the Bearer scheme when it presents no token, and starts no sign-in', async () => {
		const client = new Client({ name: 'official', version: '1' })
		await expect(client.connect(new StreamableHTTPClientTransport(URL_OF, { fetch: viaGateway(null) }))).rejects.toThrow(/401|Unauthorized|authorization/i)
	})
})

describe('the official client of the 2025 revisions', () => {
	it('opens with initialize, lists the tools, and calls them, with no session', async () => {
		sent.length = 0
		const client = new ClientV1({ name: 'older', version: '1' })
		await client.connect(new TransportV1(URL_OF, { fetch: viaGateway(AGENT_TEST_TOKEN) }))
		expect(client.getServerVersion()?.name).toBe('wacli-claudeflare')
		const { tools } = await client.listTools()
		expect(tools.map((tool) => tool.name)).toEqual(allTools().filter((tool) => AGENT_SCOPES.includes(tool.scope)).map((tool) => tool.definition.name))
		const result = await client.callTool({ name: 'messages_since', arguments: { since: new Date(T).toISOString(), incoming: true, limit: 2 } })
		const text = (result.content as { type: string; text: string }[])[0]?.text ?? ''
		expect(JSON.parse(text).items.length).toBeGreaterThan(0)
		await client.close()
		expect(sent.some((request) => request.method === 'POST')).toBe(true)
		expect(sent.every((request) => request.session === null)).toBe(true) // the server minted none for the client to send back
	})
})
