import { afterEach, describe, expect, it } from 'vitest'
import { buildServer, serveMcp } from '../../src/mcp/serve'
import type { Sdk } from '../../src/mcp/serve'
import { allTools } from '../../src/mcp/tools'
import { ALL_SCOPES } from '../../src/scopes'
import { AGENT_CALLER, captureLogs } from '../helpers'
import { SPLIT_ENV } from './helpers'
import { ACCEPT, CASES, CLIENT, CLIENT_CASES, META, MODERN } from './corpus'
import type { Answer, Case } from './corpus'
import { sdkAnswer, serveMcp as sdkServe } from './sdk-oracle'

const ANSWERS: Record<Answer, (params: Record<string, unknown>) => unknown> = {
	ok: (params) => (Object.keys(params).length === 0 ? { ok: true, value: { whatsapp: 'not_linked' } } : { ok: false, code: 'params', error: 'this call takes no parameters' }),
	budget: () => ({ ok: false, code: 'budget', error: 'the day\'s allowance is spent', retryAfterSeconds: 120 }),
	held: () => ({ ok: true, value: { outcome: 'held', lastRunEndedAt: '2026-12-14T09:30:00.000Z', retryAfterMs: 5_000 } }),
	throws: () => {
		throw new Error('stub lost')
	},
}
const envOf = (answer: Answer = 'ok') => ({ ...SPLIT_ENV, ACCOUNT: { getByName: () => ({ execute: async (_name: string, params: Record<string, unknown>) => ANSWERS[answer](params) }) } }) as unknown as Env

const requestOf = (c: Case) => new Request('https://example.test/v1/accounts/default/mcp', { method: c.method, headers: c.headers, ...(c.body === undefined ? {} : { body: c.body }) })

/** An answer as a client reads it: the status, the headers, and the whole body, an event stream line by line with each `data:` parsed. */
async function readAnswer(response: Response) {
	const text = await response.text()
	const stream = response.headers.get('content-type') === 'text/event-stream'
	const body = stream ? text.split('\n').map((line) => (line.startsWith('data: ') ? { data: JSON.parse(line.slice(6)) } : line)) : text === '' ? '' : JSON.parse(text)
	return { status: response.status, headers: Object.fromEntries([...response.headers].filter(([name]) => name !== 'date')), body }
}

const lines = captureLogs()
afterEach(() => {
	lines.length = 0
})

/** What a request gets from the endpoint and from the oracle, with the log lines each wrote, and whether the endpoint handed it to the SDK. */
async function both(c: Case) {
	const env = envOf(c.account)
	const expected = await readAnswer(await sdkServe(requestOf(c), env, 'default', AGENT_CALLER))
	const expectedLines = lines.splice(0)
	let reached = false
	const sdk: Sdk = (...args) => {
		reached = true
		return sdkAnswer(...args)
	}
	const answer = await readAnswer(await serveMcp(requestOf(c), env, 'default', AGENT_CALLER, sdk))
	return { expected: { answer: expected, lines: expectedLines }, actual: { answer, lines: lines.splice(0) }, reached }
}

// The oracle shares `toolsFor`, the instructions and the scopes with the endpoint, so both can be wrong together on what a tool is or who may call it:
// `test/mcp/scopes.test.ts` and `test/mcp/tools.test.ts` pin those as literals.
describe('the endpoint against the SDK it answers for, on everything but the tools they share', () => {
	it.each([...CASES, ...CLIENT_CASES].map((c) => [c.name, c] as const))('answers %s as the SDK does', async (_name, c) => {
		const { expected, actual } = await both(c)
		expect(actual).toEqual(expected)
	})

	it.each(CLIENT_CASES.map((c) => [c.name, c] as const))('answers %s itself, so no request an official client sends reaches the SDK', async (_name, c) => {
		expect((await both(c)).reached).toBe(false)
	})

	it('hands the SDK what it refuses, and the methods not served here', async () => {
		const handed = []
		for (const c of CASES) if ((await both(c)).reached) handed.push(c.name)
		expect(handed).toEqual(expect.arrayContaining(['2025: tools/list, an unknown version header', '2025: Accept of JSON only', '2026: Mcp-Method disagrees', '2026: an unsupported version', '2026: subscriptions/listen', '2026: ping', '2025: initialize with no version', '2026: tools/call whose name and Mcp-Name are the same encoded value']))
		expect(handed).not.toContain('2025: tools/list')
		expect(handed).not.toContain('2026: tools/list')
	})
})

/** A small deterministic generator (mulberry32), so a failing request can be found again from the seed and its index. */
function random(seed: number) {
	let state = seed
	return <T>(choices: readonly T[]): T => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return choices[Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * choices.length)] as T
	}
}

const ABSENT = Symbol('absent')
type Maybe<T> = T | typeof ABSENT
const set = (target: Record<string, unknown>, key: string, value: Maybe<unknown>) => {
	if (value !== ABSENT) target[key] = value
}

const VERSIONS: Record<'modern' | 'legacy' | 'any', readonly Maybe<string>[]> = { modern: [MODERN, MODERN, MODERN, '2025-11-25', ABSENT], legacy: ['2025-11-25', '2025-11-25', '2025-06-18', '2025-03-26', '1999-01-01', ABSENT], any: [MODERN, '2025-11-25', '2025-03-26', '1999-01-01', ABSENT] }

/**
 * One request built from the dimensions the review's fuzz covered: method, id, tool name, arguments, Accept, Content-Type, Origin, what the account
 * answers, and the era's headers and envelope, picked to agree with each other most of the time so that a served request is common, and at random otherwise.
 */
function fuzzCase(pick: ReturnType<typeof random>, index: number): Case {
	const era = pick(['modern', 'modern', 'legacy', 'legacy', 'any'] as const)
	const method = pick(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/list', 'tools/call', 'tools/call', 'tools/call', 'server/discover', 'resources/list'])
	const name = pick<Maybe<unknown>>(['account_status', 'account_status', 'chats_list', 'sync', 'auth_start', '=?base64?YQ==?=', '=?base64?YQ==?=', '=?base64?=', 7, ABSENT])
	const nameHeader = typeof name === 'string' ? name : 'x'
	const params: Record<string, unknown> = {}
	if (method === 'tools/call') {
		set(params, 'name', name)
		set(params, 'arguments', pick<Maybe<unknown>>([{}, {}, {}, { limit: 2 }, { limit: 0 }, null, [1], 'x', ABSENT]))
	}
	if (method === 'initialize') Object.assign(params, { protocolVersion: pick(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2999-01-01', MODERN]), capabilities: {}, clientInfo: CLIENT })
	const legacyMeta = { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' }
	set(params, '_meta', era === 'modern' ? pick<Maybe<unknown>>([META, META, META, legacyMeta, ABSENT]) : era === 'legacy' ? ABSENT : pick<Maybe<unknown>>([META, legacyMeta, ABSENT]))
	const message: Record<string, unknown> = { jsonrpc: '2.0', method }
	set(message, 'id', pick<Maybe<unknown>>([0, 1, 1, 1, 'a', 'a', 1.5, null, ABSENT]))
	if (Object.keys(params).length > 0 || pick([true, false])) message.params = params
	const headers: Record<string, string> = {}
	set(headers, 'MCP-Protocol-Version', pick(VERSIONS[era]))
	set(headers, 'Mcp-Method', era === 'legacy' ? ABSENT : pick<Maybe<string>>([method, method, method, 'tools/list', ABSENT]))
	set(headers, 'Mcp-Name', era === 'legacy' ? ABSENT : pick<Maybe<string>>([nameHeader, nameHeader, nameHeader, 'sync', `=?base64?${btoa('account_status')}?=`, ABSENT]))
	set(headers, 'Accept', pick<Maybe<string>>([ACCEPT, ACCEPT, ACCEPT, 'text/event-stream, application/json', 'application/json;q=0.9, text/event-stream;q=0.8', 'application/json', '*/*', ABSENT]))
	set(headers, 'Content-Type', pick(['application/json', 'application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON']))
	set(headers, 'Origin', pick<Maybe<string>>([ABSENT, ABSENT, ABSENT, ABSENT, 'https://example.test', 'https://evil.test', 'null']))
	return { name: `fuzz ${index}`, method: 'POST', headers, body: JSON.stringify(message), account: pick<Answer>(['ok', 'ok', 'budget', 'held', 'throws']) }
}

describe('the endpoint against the SDK, on requests made at random from a fixed seed', () => {
	it('answers 3,000 requests as the SDK does, and serves some of them itself', async () => {
		const pick = random(0x5eed)
		let served = 0
		for (let index = 0; index < 3_000; index++) {
			const c = fuzzCase(pick, index)
			const { expected, actual, reached } = await both(c)
			expect(actual, `${c.name}: ${JSON.stringify(c)}`).toEqual(expected)
			if (!reached) served++
		}
		expect(served).toBeGreaterThan(1_000) // so a change that handed everything to the SDK would not pass for parity
	}, 30_000)
})

describe('the steps the SDK runs after it classifies a request, which the endpoint skips', () => {
	it('asks no client capability of a request served here: the client cases declare none and the SDK answers each with a result', async () => {
		for (const c of CLIENT_CASES.filter((candidate) => candidate.headers['MCP-Protocol-Version'] === MODERN)) {
			const { body } = await readAnswer(await sdkServe(requestOf(c), envOf(), 'default', AGENT_CALLER))
			expect(body.result, c.name).toBeDefined()
		}
	})

	it('has no registered tool to check Mcp-Param headers against or to raise a scope challenge for, even with a caller that carries no scope', async () => {
		const mcp = buildServer(async () => ({ ok: true, value: {} }) as never, ALL_SCOPES)
		for (const tool of allTools()) {
			const { name } = tool.definition
			expect(mcp.toolInputSchemaJson(name), name).toBeUndefined()
			expect(await mcp.resolveScopeChallenge({ request: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }, authInfo: { token: 'x', clientId: 'x', scopes: [] } }), name).toBeUndefined()
		}
	})

	it('serves no tool whose input schema declares an x-mcp-header, whose Mcp-Param header the spec requires a server to check', () => {
		for (const tool of allTools()) expect(JSON.stringify(tool.definition.inputSchema), tool.definition.name).not.toContain('x-mcp-header')
	})
})
