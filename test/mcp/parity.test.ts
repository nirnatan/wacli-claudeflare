import { describe, expect, it } from 'vitest'
import { serveMcp } from '../../src/mcp/serve'
import type { Sdk } from '../../src/mcp/serve'
import { AGENT_SCOPES } from '../../src/scopes'
import { SPLIT_ENV } from './helpers'
import { CASES, CLIENT_CASES } from './corpus'
import type { Case } from './corpus'
import { sdkAnswer, serveMcp as sdkServe } from './sdk-oracle'

const execute = async (_name: string, params: Record<string, unknown>) =>
	Object.keys(params).length === 0 ? { ok: true, value: { whatsapp: 'not_linked' } } : { ok: false, code: 'params', error: 'this call takes no parameters' }
const env = { ...SPLIT_ENV, ACCOUNT: { getByName: () => ({ execute }) } } as unknown as Env

const requestOf = (c: Case) => new Request('https://example.test/v1/accounts/default/mcp', { method: c.method, headers: c.headers, ...(c.body === undefined ? {} : { body: c.body }) })

/** An answer as a client reads it: the status, the headers, and the one JSON-RPC message, whether sent as JSON or as an event stream. */
async function readAnswer(response: Response) {
	const text = await response.text()
	const data = /^data: (.*)$/m.exec(text)?.[1]
	return { status: response.status, headers: Object.fromEntries([...response.headers].filter(([name]) => name !== 'date')), message: text === '' ? '' : JSON.parse(data ?? text) }
}

/** The endpoint's answer, and whether it handed the request to the SDK. */
async function endpoint(c: Case) {
	let reached = false
	const sdk: Sdk = (...args) => {
		reached = true
		return sdkAnswer(...args)
	}
	return { answer: await readAnswer(await serveMcp(requestOf(c), env, 'default', AGENT_SCOPES, sdk)), reached }
}

describe('the endpoint against the SDK it answers for', () => {
	it.each([...CASES, ...CLIENT_CASES].map((c) => [c.name, c] as const))('answers %s as the SDK does', async (_name, c) => {
		const expected = await readAnswer(await sdkServe(requestOf(c), env, 'default', AGENT_SCOPES))
		expect((await endpoint(c)).answer).toEqual(expected)
	})

	it.each(CLIENT_CASES.map((c) => [c.name, c] as const))('answers %s itself, so no request an official client sends reaches the SDK', async (_name, c) => {
		expect((await endpoint(c)).reached).toBe(false)
	})

	it('hands the SDK what it refuses, and the methods not served here', async () => {
		const handed = []
		for (const c of CASES) if ((await endpoint(c)).reached) handed.push(c.name)
		expect(handed).toEqual(expect.arrayContaining(['2025: tools/list, an unknown version header', '2025: Accept of JSON only', '2026: Mcp-Method disagrees', '2026: an unsupported version', '2026: subscriptions/listen', '2026: ping', '2025: initialize with no version', '2026: tools/call whose name and Mcp-Name are the same encoded value']))
		expect(handed).not.toContain('2025: tools/list')
		expect(handed).not.toContain('2026: tools/list')
	})
})
